// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 26 (S26-2, #8609): Formula-injection-safe 4-sheet Excel (.xlsx) builder for the 1-Click BHXH Dossier Pack:
// 1. Doi chieu 338x-C12 (3383/3384/3385-3386/3382 GL Tie-Out + C12 summary + D02-LT & TK1-TS readiness)
// 2. D02-LT (Monthly BHXH D02-LT via buildD02LtListing, sealed identifiers kept sealed)
// 3. TK1-TS San sang (Per-employee BHXH number readiness 'Co so BHXH' / 'Chua co so BHXH' + PDPL redaction)
// 4. Chenh lech C12 (C12 vs Ludy discrepancy table, formula-safe, zero unsealed PII)
import { PassThrough } from 'node:stream';
import ExcelJS from 'exceljs';
import {
  HR_ERASED_NAME,
  type HrBhxhPackSummary,
  type HrC12DiscrepancyStatus,
  type HrC12MatchedBy,
} from '@ludy/kernel-contract';
import {
  DECLARATION_NOT_SENT,
  DECLARATION_NOTICE,
  type DeclarationDocument,
  type DeclarationEmployer,
} from './declarations.ts';
import { neutralizeSpreadsheetCell } from './employee-bulk-io.ts';
import {
  setCountCell,
  setMoneyCell,
  writeDeclarationBanner,
  writeDeclarationTable,
} from './filing-pack-xlsx.ts';

const EXCEL_TEXT_FMT = '@';

export interface Tk1TsReadinessRow {
  employeeId: string;
  name: string;
  departmentName: string | null;
  jobTitle: string | null;
  hasInsuranceNumber: boolean;
  hasIdentityNumber: boolean;
  hasBirthDate: boolean;
  hasAddress: boolean;
  erased: boolean;
}

export interface BhxhC12ExportRow {
  rowNumber: number | null;
  alias: string;
  employeeName: string | null;
  erased: boolean;
  status: HrC12DiscrepancyStatus;
  matchedBy: HrC12MatchedBy;
  c12Wage: string;
  ludyWage: string;
  wageDiff: string;
  c12EmployeeContrib: string;
  ludyEmployeeContrib: string;
  employeeContribDiff: string;
  c12EmployerContrib: string;
  ludyEmployerContrib: string;
  employerContribDiff: string;
  note: string | null;
}

export interface BhxhC12ExportMeta {
  id: string;
  status: 'previewed' | 'confirmed';
  fileSha256: string;
  totalC12Rows: number;
  matchedCount: number;
  baseMismatchCount: number;
  missingOnLudyCount: number;
  missingOnC12Count: number;
  rows: BhxhC12ExportRow[];
}

export interface BuildBhxhFundPackWorkbookInput {
  summary: HrBhxhPackSummary;
  employer: DeclarationEmployer;
  d02Doc: DeclarationDocument;
  tk1tsRows: readonly Tk1TsReadinessRow[];
  c12Meta: BhxhC12ExportMeta | null;
  sealedNotice: string;
  brand?: string;
}

const C12_STATUS_LABEL: Readonly<Record<HrC12DiscrepancyStatus, string>> = {
  matched: 'Khớp',
  base_mismatch: 'Lệch mức/số đóng',
  missing_on_ludy: 'Có trên C12, thiếu trên Ludy',
  missing_on_c12: 'Có trên Ludy, thiếu trên C12',
};

const C12_MATCHED_BY_LABEL: Readonly<Record<HrC12MatchedBy, string>> = {
  employee_code: 'Mã nhân viên',
  insurance_number: 'Số sổ BHXH',
  name: 'Họ tên',
  ludy_only: 'Chỉ có trên Ludy',
  unmatched: 'Chưa khớp',
};

function sanitizeText(value: string): string {
  return neutralizeSpreadsheetCell(value.replace(/\u2014/g, '-').replace(/\u2013/g, '-'));
}

function setSafeBhxhText(cell: ExcelJS.Cell, value: string): void {
  cell.value = sanitizeText(value);
  cell.numFmt = EXCEL_TEXT_FMT;
}

function addBhxhTextRow(ws: ExcelJS.Worksheet, values: readonly string[], bold = false): void {
  const row = ws.addRow([]);
  values.forEach((v, idx) => setSafeBhxhText(row.getCell(idx + 1), v));
  if (bold) row.font = { bold: true };
  row.commit();
}

function writeDocNotes(ws: ExcelJS.Worksheet, notes: readonly string[]): void {
  addBhxhTextRow(ws, []);
  addBhxhTextRow(ws, ['Ghi chú'], true);
  for (const note of notes) {
    addBhxhTextRow(ws, [note]);
  }
}

/** Builds a formula-injection-safe 4-sheet Excel (.xlsx) workbook for the BHXH Dossier Pack. */
export async function buildBhxhFundPackWorkbook(input: BuildBhxhFundPackWorkbookInput): Promise<Uint8Array> {
  const { summary, employer, d02Doc, tk1tsRows, c12Meta, sealedNotice, brand = 'Ludy' } = input;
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
    // Sheet 1: Doi chieu 338x-C12
    const wsCover = workbook.addWorksheet('Doi chieu 338x-C12');
    addBhxhTextRow(wsCover, [DECLARATION_NOTICE.toUpperCase()], true);
    addBhxhTextRow(wsCover, [`GÓI HỒ SƠ BHXH THÁNG ${summary.month} - ĐỐI CHIẾU QUỸ 338x, SỔ CÁI VÀ C12`], true);
    addBhxhTextRow(wsCover, [DECLARATION_NOT_SENT]);
    addBhxhTextRow(wsCover, ['Đơn vị', employer.name]);
    addBhxhTextRow(wsCover, ['Mã số thuế', employer.taxCode ?? '']);
    addBhxhTextRow(wsCover, ['Địa chỉ', employer.address ?? '']);
    addBhxhTextRow(wsCover, ['Tháng đối chiếu', summary.month]);
    addBhxhTextRow(
      wsCover,
      ['Chế độ kế toán', summary.regime === 'tt99' ? 'Thông tư 99/2025/TT-BTC' : 'Thông tư 133/2016/TT-BTC'],
    );
    addBhxhTextRow(wsCover, ['Số bảng lương đã duyệt', String(summary.approvedRunCount)]);
    addBhxhTextRow(wsCover, []);

    addBhxhTextRow(wsCover, [`1. Đối chiếu quỹ BHXH, BHYT, BHTN, KPCĐ với Sổ cái TK 338x (Tháng ${summary.month})`], true);
    addBhxhTextRow(
      wsCover,
      [
        'Tài khoản',
        'Diễn giải',
        'Phần NLĐ (Bảng lương)',
        'Phần đơn vị (Bảng lương)',
        'Tổng dự kiến (Bảng lương)',
        'Sổ cái Có (Kỳ)',
        'Sổ cái Nợ (Kỳ)',
        'Chênh lệch (Bảng lương - Sổ cái Có)',
        'Trạng thái',
      ],
      true,
    );

    for (const r of summary.fundRows) {
      const row = wsCover.addRow([]);
      setSafeBhxhText(row.getCell(1), r.accountCode);
      setSafeBhxhText(row.getCell(2), r.accountLabel);
      setMoneyCell(row.getCell(3), r.employeeAmount);
      setMoneyCell(row.getCell(4), r.employerAmount);
      setMoneyCell(row.getCell(5), r.expectedTotal);
      setMoneyCell(row.getCell(6), r.glCredit);
      setMoneyCell(row.getCell(7), r.glDebit);
      setMoneyCell(row.getCell(8), r.variance);
      setSafeBhxhText(
        row.getCell(9),
        !summary.glAvailable ? 'Chưa có sổ cái' : r.matched ? 'Khớp' : 'Chênh lệch',
      );
      row.commit();
    }

    const totalRow = wsCover.addRow([]);
    setSafeBhxhText(totalRow.getCell(1), '338x');
    setSafeBhxhText(totalRow.getCell(2), 'Tổng cộng quỹ BHXH, BHYT, BHTN, KPCĐ');
    setSafeBhxhText(totalRow.getCell(3), '');
    setSafeBhxhText(totalRow.getCell(4), '');
    setMoneyCell(totalRow.getCell(5), summary.expected338xTotal);
    setMoneyCell(totalRow.getCell(6), summary.gl338xCreditTotal);
    setMoneyCell(totalRow.getCell(7), summary.gl338xDebitTotal);
    setMoneyCell(totalRow.getCell(8), summary.glVarianceTotal);
    setSafeBhxhText(
      totalRow.getCell(9),
      !summary.glAvailable ? 'Chưa có sổ cái' : summary.glAllMatched ? 'Khớp' : 'Chênh lệch',
    );
    totalRow.font = { bold: true };
    totalRow.commit();

    addBhxhTextRow(wsCover, []);
    addBhxhTextRow(wsCover, ['2. Đối chiếu tổng hợp với Thông báo BHXH mẫu C12'], true);
    addBhxhTextRow(wsCover, ['Chỉ tiêu', 'Thông báo C12', 'Bảng lương Ludy', 'Chênh lệch (C12 - Ludy)', 'Ghi chú'], true);

    const writeC12SummaryRow = (
      label: string,
      c12Val: string,
      ludyVal: string,
      diffVal: string,
      note: string,
    ): void => {
      const row = wsCover.addRow([]);
      setSafeBhxhText(row.getCell(1), label);
      setMoneyCell(row.getCell(2), c12Val);
      setMoneyCell(row.getCell(3), ludyVal);
      setMoneyCell(row.getCell(4), diffVal);
      setSafeBhxhText(row.getCell(5), note);
      row.commit();
    };

    const c12StateNote =
      summary.c12Status === 'confirmed'
        ? 'C12 đã xác nhận'
        : summary.c12Status === 'previewed'
          ? 'C12 bản xem trước'
          : 'Chưa tải tệp C12';

    writeC12SummaryRow(
      'Tổng quỹ lương làm căn cứ đóng BHXH',
      summary.c12TotalWage,
      summary.ludyC12TotalWage,
      summary.c12WageDiff,
      c12StateNote,
    );
    writeC12SummaryRow(
      'Tổng phần người lao động (NLĐ) đóng BHXH/BHYT/BHTN',
      summary.c12TotalEmployeeContrib,
      summary.ludyC12TotalEmployeeContrib,
      summary.c12EmployeeContribDiff,
      c12StateNote,
    );
    writeC12SummaryRow(
      'Tổng phần đơn vị đóng BHXH/BHYT/BHTN',
      summary.c12TotalEmployerContrib,
      summary.ludyC12TotalEmployerContrib,
      summary.c12EmployerContribDiff,
      c12StateNote,
    );

    const expectedBhxhRow = wsCover.addRow([]);
    setSafeBhxhText(expectedBhxhRow.getCell(1), 'Tổng dự kiến BHXH/BHYT/BHTN (3383+3384+BHTN) từ bảng lương tháng');
    setSafeBhxhText(expectedBhxhRow.getCell(2), '');
    setMoneyCell(expectedBhxhRow.getCell(3), summary.expectedBhxhC12Total);
    setSafeBhxhText(expectedBhxhRow.getCell(4), '');
    setSafeBhxhText(expectedBhxhRow.getCell(5), 'Không gồm KPCĐ TK 3382');
    expectedBhxhRow.commit();

    addBhxhTextRow(wsCover, []);
    addBhxhTextRow(wsCover, ['3. Tóm tắt sẵn sàng D02-LT, TK1-TS và C12'], true);
    addBhxhTextRow(wsCover, ['Chỉ tiêu', 'Số lượng / Trạng thái'], true);

    const writeCountRow = (label: string, val: number | string) => {
      const row = wsCover.addRow([]);
      setSafeBhxhText(row.getCell(1), label);
      if (typeof val === 'number') setCountCell(row.getCell(2), String(val));
      else setSafeBhxhText(row.getCell(2), val);
      row.commit();
    };

    writeCountRow('Số người lao động trong kỳ bảng lương tháng', summary.d02EmployeeCount);
    writeCountRow('Số dòng biến động D02-LT tháng', summary.d02MovementCount);
    writeCountRow('Tổng nhân viên kiểm tra sẵn sàng TK1-TS', summary.tk1tsTotalCount);
    writeCountRow('Nhân viên đã có số sổ BHXH (Co so BHXH)', summary.tk1tsReadyCount);
    writeCountRow('Nhân viên chưa có số sổ BHXH (Chua co so BHXH)', summary.tk1tsMissingCount);
    writeCountRow('Trạng thái đối chiếu C12', c12StateNote);
    writeCountRow('Số dòng khớp trên C12', summary.c12MatchedCount);
    writeCountRow('Số dòng chênh lệch trên C12', summary.c12DiffCount);

    addBhxhTextRow(wsCover, []);
    addBhxhTextRow(wsCover, ['Lưu ý'], true);
    addBhxhTextRow(wsCover, [sealedNotice]);
    for (const warning of summary.warnings) {
      addBhxhTextRow(wsCover, [warning]);
    }
    wsCover.commit();

    // Sheet 2: D02-LT
    const wsD02 = workbook.addWorksheet('D02-LT');
    writeDeclarationBanner(wsD02, d02Doc);
    addBhxhTextRow(wsD02, []);
    for (const sheet of d02Doc.sheets) {
      writeDeclarationTable(wsD02, sheet, false);
    }
    writeDocNotes(wsD02, d02Doc.notes);
    wsD02.commit();

    // Sheet 3: TK1-TS San sang
    const wsTk1ts = workbook.addWorksheet('TK1-TS San sang');
    addBhxhTextRow(wsTk1ts, [DECLARATION_NOTICE.toUpperCase()], true);
    addBhxhTextRow(wsTk1ts, [`KIỂM TRA SẴN SÀNG TK1-TS (ĐĂNG KÝ THAM GIA BHXH) THÁNG ${summary.month}`], true);
    addBhxhTextRow(wsTk1ts, [DECLARATION_NOT_SENT]);
    addBhxhTextRow(wsTk1ts, ['Đơn vị', employer.name]);
    addBhxhTextRow(wsTk1ts, ['Tháng', summary.month]);
    addBhxhTextRow(wsTk1ts, []);
    addBhxhTextRow(
      wsTk1ts,
      [
        'STT',
        'Họ và tên nhân viên',
        'Phòng ban',
        'Chức danh',
        'Trạng thái số sổ BHXH',
        'Số định danh cá nhân (CCCD)',
        'Ngày sinh',
        'Địa chỉ',
        'Ghi chú',
      ],
      true,
    );

    tk1tsRows.forEach((item, index) => {
      const row = wsTk1ts.addRow([]);
      const displayName = item.erased ? HR_ERASED_NAME : item.name;
      const insuranceStatus = !item.erased && item.hasInsuranceNumber ? 'Co so BHXH' : 'Chua co so BHXH';
      const idStatus = item.erased
        ? 'Da xoa theo PDPL'
        : item.hasIdentityNumber
          ? 'Da luu (niem phong)'
          : 'Chua co';
      const birthStatus = item.erased ? '' : item.hasBirthDate ? 'Da co' : 'Chua co';
      const addressStatus = item.erased ? '' : item.hasAddress ? 'Da co' : 'Chua co';
      const note = item.erased
        ? 'Hồ sơ đã xóa thông tin định danh theo PDPL'
        : item.hasInsuranceNumber
          ? 'Đã có số sổ BHXH (đang niêm phong)'
          : 'Cần lập TK1-TS hoặc bổ sung số sổ BHXH';

      setCountCell(row.getCell(1), String(index + 1));
      setSafeBhxhText(row.getCell(2), displayName);
      setSafeBhxhText(row.getCell(3), item.erased ? '' : (item.departmentName ?? ''));
      setSafeBhxhText(row.getCell(4), item.erased ? '' : (item.jobTitle ?? ''));
      setSafeBhxhText(row.getCell(5), insuranceStatus);
      setSafeBhxhText(row.getCell(6), idStatus);
      setSafeBhxhText(row.getCell(7), birthStatus);
      setSafeBhxhText(row.getCell(8), addressStatus);
      setSafeBhxhText(row.getCell(9), note);
      row.commit();
    });

    writeDocNotes(wsTk1ts, [sealedNotice]);
    wsTk1ts.commit();

    // Sheet 4: Chenh lech C12
    const wsC12 = workbook.addWorksheet('Chenh lech C12');
    addBhxhTextRow(wsC12, [DECLARATION_NOTICE.toUpperCase()], true);
    addBhxhTextRow(wsC12, [`CHI TIẾT ĐỐI CHIẾU THÔNG BÁO BHXH MẪU C12 THÁNG ${summary.month}`], true);
    addBhxhTextRow(wsC12, [DECLARATION_NOT_SENT]);
    addBhxhTextRow(wsC12, ['Đơn vị', employer.name]);
    addBhxhTextRow(wsC12, ['Tháng', summary.month]);
    addBhxhTextRow(wsC12, []);

    if (!c12Meta) {
      addBhxhTextRow(
        wsC12,
        [`Chưa có bản đối chiếu thông báo BHXH C12 cho tháng ${summary.month}. Vui lòng tải tệp C12 trên màn hình Bảng kê khai báo.`],
      );
    } else {
      addBhxhTextRow(wsC12, ['Mã bản đối chiếu', c12Meta.id]);
      addBhxhTextRow(wsC12, ['Trạng thái bản đối chiếu', c12Meta.status === 'confirmed' ? 'Đã xác nhận' : 'Bản xem trước']);
      addBhxhTextRow(wsC12, ['Mã kiểm tra tệp C12 (SHA-256)', c12Meta.fileSha256]);
      addBhxhTextRow(wsC12, ['Tổng số dòng C12', String(c12Meta.totalC12Rows)]);
      addBhxhTextRow(wsC12, ['Số dòng khớp', String(c12Meta.matchedCount)]);
      addBhxhTextRow(wsC12, ['Lệch mức / số đóng', String(c12Meta.baseMismatchCount)]);
      addBhxhTextRow(wsC12, ['Có trên C12, thiếu trên Ludy', String(c12Meta.missingOnLudyCount)]);
      addBhxhTextRow(wsC12, ['Có trên Ludy, thiếu trên C12', String(c12Meta.missingOnC12Count)]);
      addBhxhTextRow(wsC12, []);

      addBhxhTextRow(
        wsC12,
        [
          'Dòng C12',
          'Mã ẩn danh',
          'Họ và tên nhân viên',
          'Trạng thái',
          'Cách khớp',
          'Lương đóng C12',
          'Lương đóng Ludy',
          'Chênh lệch lương',
          'NLĐ đóng C12',
          'NLĐ đóng Ludy',
          'Chênh lệch NLĐ',
          'Đơn vị đóng C12',
          'Đơn vị đóng Ludy',
          'Chênh lệch đơn vị',
          'Ghi chú',
        ],
        true,
      );

      for (const item of c12Meta.rows) {
        const row = wsC12.addRow([]);
        if (item.rowNumber !== null) setCountCell(row.getCell(1), String(item.rowNumber));
        else setSafeBhxhText(row.getCell(1), '');
        setSafeBhxhText(row.getCell(2), item.alias);
        setSafeBhxhText(
          row.getCell(3),
          item.erased ? HR_ERASED_NAME : (item.employeeName ?? ''),
        );
        setSafeBhxhText(row.getCell(4), C12_STATUS_LABEL[item.status] ?? item.status);
        setSafeBhxhText(row.getCell(5), C12_MATCHED_BY_LABEL[item.matchedBy] ?? item.matchedBy);
        setMoneyCell(row.getCell(6), item.c12Wage);
        setMoneyCell(row.getCell(7), item.ludyWage);
        setMoneyCell(row.getCell(8), item.wageDiff);
        setMoneyCell(row.getCell(9), item.c12EmployeeContrib);
        setMoneyCell(row.getCell(10), item.ludyEmployeeContrib);
        setMoneyCell(row.getCell(11), item.employeeContribDiff);
        setMoneyCell(row.getCell(12), item.c12EmployerContrib);
        setMoneyCell(row.getCell(13), item.ludyEmployerContrib);
        setMoneyCell(row.getCell(14), item.employerContribDiff);
        setSafeBhxhText(row.getCell(15), item.erased ? 'Hồ sơ đã xóa thông tin định danh theo PDPL' : (item.note ?? ''));
        row.commit();
      }
    }

    writeDocNotes(wsC12, [sealedNotice]);
    wsC12.commit();

    await workbook.commit();
  } catch (error) {
    sink.destroy();
    throw error;
  }

  await finished;
  return new Uint8Array(Buffer.concat(chunks));
}
