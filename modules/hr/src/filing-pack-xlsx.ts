// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 24 (S24-2, #8528): Formula-injection-safe 3-sheet Excel (.xlsx) builder for the Monthly Filing Pack:
// 1. Doi chieu So cai (Payroll GL Tie-Out 334/3383/3384/3385-3386/3382/3335/141 + 05/KK-TNCN <-> 3335)
// 2. D02-LT (Monthly BHXH D02-LT from approved payroll runs)
// 3. 05-KK-TNCN (Corresponding quarter PIT summary & schedules via buildQuarterly)
import { PassThrough } from 'node:stream';
import ExcelJS from 'exceljs';
import type { HrFilingPackSummary } from '@ludy/kernel-contract';
import { money, toMoney } from '@ludy/l10n-vn';
import { DECLARATION_NOTICE, DECLARATION_NOT_SENT, type DeclarationDocument } from './declarations.ts';
import { amountCell } from './declaration-xlsx.ts';
import { neutralizeFormulaText } from './executive-dashboard.ts';

const EXCEL_TEXT_FMT = '@';
const COUNT_RE = /^\d{1,9}$/;
const NUMERIC_STRING_RE = /^-?\d+(?:\.\d+)?$/;

export function setSafeText(cell: ExcelJS.Cell, value: string): void {
  cell.value = neutralizeFormulaText(value);
  cell.numFmt = EXCEL_TEXT_FMT;
}

export function setMoneyCell(cell: ExcelJS.Cell, amount: string): void {
  const a = amountCell(amount);
  cell.value = a.value;
  if (a.kind === 'number') {
    cell.numFmt = a.numFmt;
  } else {
    cell.numFmt = EXCEL_TEXT_FMT;
    cell.alignment = { horizontal: 'right' };
  }
}

export function setCountCell(cell: ExcelJS.Cell, value: string): void {
  if (COUNT_RE.test(value)) {
    cell.value = Number(value);
    cell.numFmt = '0';
  } else {
    setSafeText(cell, value);
  }
}

export function addTextRow(ws: ExcelJS.Worksheet, values: readonly string[], bold = false): void {
  const row = ws.addRow([]);
  values.forEach((v, idx) => setSafeText(row.getCell(idx + 1), v));
  if (bold) row.font = { bold: true };
  row.commit();
}

interface PrintableDeclarationBanner {
  notice: string;
  title: string;
  layout: { form: string; version: string };
  draft: string | null;
  notSent: string;
  header: ReadonlyArray<{ label: string; value: string }>;
}

interface PrintableDeclarationColumn {
  key: string;
  header: string;
  kind: 'text' | 'money' | 'count';
}

interface PrintableDeclarationSheet {
  title: string;
  columns: ReadonlyArray<PrintableDeclarationColumn>;
  rows: ReadonlyArray<Record<string, string>>;
  totals?: Record<string, string> | undefined;
}

export function writeDeclarationBanner(
  ws: ExcelJS.Worksheet,
  doc: PrintableDeclarationBanner,
): void {
  addTextRow(ws, [doc.notice.toUpperCase()], true);
  addTextRow(ws, [doc.title], true);
  addTextRow(ws, [`Mẫu: ${doc.layout.form} | Phiên bản bố cục: ${doc.layout.version}`]);
  if (doc.draft) addTextRow(ws, [doc.draft], true);
  addTextRow(ws, [doc.notSent]);
  for (const h of doc.header) {
    addTextRow(ws, [h.label, h.value]);
  }
}

export function writeDeclarationTable(
  ws: ExcelJS.Worksheet,
  sheet: PrintableDeclarationSheet,
  treatNumericTextAsMoney = false,
): void {
  addTextRow(ws, [sheet.title], true);
  addTextRow(
    ws,
    sheet.columns.map((c) => c.header),
    true,
  );
  const writeRow = (data: Record<string, string>, bold = false): void => {
    const row = ws.addRow([]);
    sheet.columns.forEach((col, i) => {
      const cell = row.getCell(i + 1);
      const v = data[col.key] ?? '';
      if (col.kind === 'count') {
        setCountCell(cell, v);
      } else if (col.kind === 'money' && v !== '') {
        setMoneyCell(cell, v);
      } else if (treatNumericTextAsMoney && col.key === 'value' && NUMERIC_STRING_RE.test(v)) {
        setMoneyCell(cell, v);
      } else {
        setSafeText(cell, v);
      }
    });
    if (bold) row.font = { bold: true };
    row.commit();
  };
  for (const r of sheet.rows) {
    writeRow(r, false);
  }
  if (sheet.totals) {
    writeRow(sheet.totals, true);
  }
}

export interface BuildFilingPackWorkbookInput {
  summary: HrFilingPackSummary;
  employer: { name: string; taxCode: string | null; address: string | null };
  d02Doc: DeclarationDocument;
  kkDoc: DeclarationDocument;
  brand?: string;
}

/** Builds a formula-injection-safe 3-sheet Excel (.xlsx) workbook for the Monthly Filing Pack. */
export async function buildFilingPackWorkbook(input: BuildFilingPackWorkbookInput): Promise<Uint8Array> {
  const { summary, employer, d02Doc, kkDoc, brand = 'Ludy' } = input;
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
    // Sheet 1: GL Tie-Out (Doi chieu So cai)
    const wsCover = workbook.addWorksheet('Doi chieu So cai');
    addTextRow(wsCover, [DECLARATION_NOTICE.toUpperCase()], true);
    addTextRow(wsCover, [`GÓI HỒ SƠ KHAI BÁO THÁNG ${summary.month} - ĐỐI CHIẾU SỔ CÁI`], true);
    addTextRow(wsCover, [DECLARATION_NOT_SENT]);
    addTextRow(wsCover, ['Đơn vị', employer.name]);
    addTextRow(wsCover, ['Mã số thuế', employer.taxCode ?? '']);
    addTextRow(wsCover, ['Địa chỉ', employer.address ?? '']);
    addTextRow(wsCover, ['Tháng', summary.month]);
    addTextRow(wsCover, ['Quý đối chiếu 05/KK-TNCN', summary.quarter]);
    addTextRow(
      wsCover,
      ['Chế độ kế toán', summary.regime === 'tt99' ? 'Thông tư 99/2025/TT-BTC' : 'Thông tư 133/2016/TT-BTC'],
    );
    addTextRow(wsCover, ['Số bảng lương đã duyệt', String(summary.runCount)]);
    addTextRow(wsCover, []);

    addTextRow(wsCover, [`1. Đối chiếu hạch toán lương theo tài khoản (Tháng ${summary.month})`], true);
    addTextRow(
      wsCover,
      [
        'Tài khoản',
        'Diễn giải',
        'Phát sinh dự kiến (Bảng lương)',
        'Sổ cái Có (Kỳ)',
        'Sổ cái Nợ (Kỳ)',
        'Chênh lệch (Bảng lương - Sổ cái Có)',
        'Trạng thái',
      ],
      true,
    );
    for (const r of summary.glTieOut) {
      const row = wsCover.addRow([]);
      setSafeText(row.getCell(1), r.accountCode);
      setSafeText(row.getCell(2), r.accountLabel);
      setMoneyCell(row.getCell(3), r.expectedAccrued);
      setMoneyCell(row.getCell(4), r.glCredit);
      setMoneyCell(row.getCell(5), r.glDebit);
      setMoneyCell(row.getCell(6), r.variance);
      setSafeText(
        row.getCell(7),
        !summary.glAvailable ? 'Chưa có sổ cái' : r.matched ? 'Khớp' : 'Chênh lệch',
      );
      row.commit();
    }

    addTextRow(wsCover, []);
    addTextRow(wsCover, ['2. Đối chiếu thuế TNCN: 05/KK-TNCN và TK 3335'], true);
    addTextRow(
      wsCover,
      ['Chỉ tiêu', 'Kỳ', 'Tờ khai / Bảng lương', 'TK 3335 Sổ cái Có', 'Chênh lệch', 'Trạng thái'],
      true,
    );
    const kkPitVariance = toMoney(money(summary.kkPitWithheldTotal).minus(money(summary.glQuarter3335Credit)));
    const monthPitVariance = toMoney(money(summary.monthPitWithheldTotal).minus(money(summary.gl3335Credit)));

    const writePitRow = (
      label: string,
      periodLabel: string,
      payrollVal: string,
      glVal: string | null,
      varianceVal: string | null,
      matched: boolean | null,
    ): void => {
      const row = wsCover.addRow([]);
      setSafeText(row.getCell(1), label);
      setSafeText(row.getCell(2), periodLabel);
      setMoneyCell(row.getCell(3), payrollVal);
      if (glVal !== null) setMoneyCell(row.getCell(4), glVal);
      else setSafeText(row.getCell(4), '');
      if (varianceVal !== null) setMoneyCell(row.getCell(5), varianceVal);
      else setSafeText(row.getCell(5), '');
      setSafeText(
        row.getCell(6),
        matched === null ? '' : !summary.glAvailable ? 'Chưa có sổ cái' : matched ? 'Khớp' : 'Chênh lệch',
      );
      row.commit();
    };

    writePitRow(
      'Thuế TNCN đã khấu trừ (05/KK-TNCN và TK 3335)',
      summary.quarter,
      summary.kkPitWithheldTotal,
      summary.glQuarter3335Credit,
      kkPitVariance,
      money(kkPitVariance).isZero(),
    );
    writePitRow(
      'Thuế TNCN đã khấu trừ (Bảng lương tháng và TK 3335)',
      summary.month,
      summary.monthPitWithheldTotal,
      summary.gl3335Credit,
      monthPitVariance,
      money(monthPitVariance).isZero(),
    );
    writePitRow(
      'Tổng thu nhập chịu thuế (05/KK-TNCN)',
      summary.quarter,
      summary.kkTaxableTotal,
      null,
      null,
      null,
    );

    if (summary.warnings.length > 0) {
      addTextRow(wsCover, []);
      addTextRow(wsCover, ['Lưu ý'], true);
      for (const warning of summary.warnings) {
        addTextRow(wsCover, [warning]);
      }
    }
    wsCover.commit();

    // Sheet 2: D02-LT
    const wsD02 = workbook.addWorksheet('D02-LT');
    writeDeclarationBanner(wsD02, d02Doc);
    addTextRow(wsD02, []);
    for (const sheet of d02Doc.sheets) {
      writeDeclarationTable(wsD02, sheet, false);
    }
    addTextRow(wsD02, []);
    addTextRow(wsD02, ['Ghi chú'], true);
    for (const note of d02Doc.notes) {
      addTextRow(wsD02, [note]);
    }
    wsD02.commit();

    // Sheet 3: 05-KK-TNCN
    const wsKk = workbook.addWorksheet('05-KK-TNCN');
    writeDeclarationBanner(wsKk, kkDoc);
    for (let i = 0; i < kkDoc.sheets.length; i += 1) {
      addTextRow(wsKk, []);
      writeDeclarationTable(wsKk, kkDoc.sheets[i]!, i === 0);
    }
    addTextRow(wsKk, []);
    addTextRow(wsKk, ['Ghi chú'], true);
    for (const note of kkDoc.notes) {
      addTextRow(wsKk, [note]);
    }
    wsKk.commit();

    await workbook.commit();
  } catch (error) {
    sink.destroy();
    throw error;
  }

  await finished;
  return new Uint8Array(Buffer.concat(chunks));
}

/** Parses an exported filing-pack .xlsx buffer via ExcelJS and returns worksheet names, formula count, and cell texts. */
export async function inspectFilingPackWorkbook(bytes: Uint8Array): Promise<{
  sheetNames: string[];
  formulaCells: number;
  stringValues: string[];
  sheetTexts: Record<string, string[]>;
}> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(bytes) as unknown as Parameters<ExcelJS.Xlsx['load']>[0]);
  const sheetNames = wb.worksheets.map((ws) => ws.name);
  let formulaCells = 0;
  const stringValues: string[] = [];
  const sheetTexts: Record<string, string[]> = {};
  for (const ws of wb.worksheets) {
    const texts: string[] = [];
    ws.eachRow((row) => {
      row.eachCell((cell) => {
        if (cell.formula || cell.type === ExcelJS.ValueType.Formula) formulaCells += 1;
        if (typeof cell.value === 'string') stringValues.push(cell.value);
        if (cell.value !== null && cell.value !== undefined) texts.push(String(cell.value));
      });
    });
    sheetTexts[ws.name] = texts;
  }
  return { sheetNames, formulaCells, stringValues, sheetTexts };
}
