// SPDX-License-Identifier: AGPL-3.0-only
// Shared printable header and signature-footer chrome for accounting workbooks (#6880):
// trial balance, general ledger, journal, and B01/B02/B03/B09 financial statements.
//
// Law note: statutory form codes (Circular 133/2016 or Circular 99 appendixes) are written ONLY when
// explicitly verified from primary text and passed via `formCode`. When omitted, sheets use Ludy's
// clean unit header without claiming a statutory form number (matching voucher print #6814).
// Every text cell uses the '@' Text format so hostile payloads are never evaluated as formulas.
import type ExcelJS from 'exceljs';

const TEXT_FORMAT = '@';
const NOTICE_COLOR = 'FFB45309';

export const BOOK_SIGNATURE_DATE_LINE = 'Ngày ..... tháng ..... năm .....';
export const BOOK_SIGNATURE_ROLES = [
  'Người lập biểu',
  'Kế toán trưởng',
  'Người đại diện theo pháp luật',
] as const;
export const BOOK_SIGNATURE_HINTS = [
  '(Ký, họ tên)',
  '(Ký, họ tên)',
  '(Ký, họ tên, đóng dấu)',
] as const;
export const BOOK_SIGNATURE_ROW_COUNT = 4;

export interface BookExportUnit {
  name?: string | null | undefined;
  taxCode?: string | null | undefined;
  address?: string | null | undefined;
}

export interface BookExportHeaderOptions {
  unit?: BookExportUnit | undefined;
  fallbackName?: string | undefined;
  /** Verified statutory form code only; omit when unverified. */
  formCode?: string | null | undefined;
  title: string;
  period?: string | null | undefined;
  /** Draft or regulatory notices placed at the top of the sheet in bold amber. */
  notices?: readonly string[] | undefined;
  /** Column index (1-based) or column key where header lines are placed. Defaults to 1. */
  col?: number | string | undefined;
  /** Commit each row as it is added (required for streaming WorkbookWriter sheets). */
  commit?: boolean | undefined;
}

export interface BookExportFooterOptions {
  /** Total columns in the sheet table (minimum 3). */
  columnCount: number;
  /** Commit each row as it is added (required for streaming WorkbookWriter sheets). */
  commit?: boolean | undefined;
}

function writeText(cell: ExcelJS.Cell, value: string): void {
  cell.value = value;
  cell.numFmt = TEXT_FORMAT;
}

function clean(value: string | null | undefined): string {
  return value?.trim() ?? '';
}

/** Merges explicit unit metadata with a fallback org name/slug. */
export function resolveBookUnit(unit: BookExportUnit | undefined, fallbackName: string): BookExportUnit {
  const name = clean(unit?.name) || clean(fallbackName);
  const taxCode = clean(unit?.taxCode);
  const address = clean(unit?.address);
  return {
    ...(name ? { name } : {}),
    ...(taxCode ? { taxCode } : {}),
    ...(address ? { address } : {}),
  };
}

interface HeaderLine {
  text: string;
  bold: boolean;
  notice?: boolean;
}

function buildHeaderLines(options: BookExportHeaderOptions): HeaderLine[] {
  const lines: HeaderLine[] = [];
  for (const notice of options.notices ?? []) {
    const trimmed = clean(notice);
    if (trimmed) lines.push({ text: trimmed, bold: true, notice: true });
  }
  const unitName = clean(options.unit?.name) || clean(options.fallbackName);
  if (unitName) lines.push({ text: `Đơn vị: ${unitName}`, bold: true });
  const taxCode = clean(options.unit?.taxCode);
  if (taxCode) lines.push({ text: `MST: ${taxCode}`, bold: false });
  const address = clean(options.unit?.address);
  if (address) lines.push({ text: `Địa chỉ: ${address}`, bold: false });
  const formCode = clean(options.formCode);
  if (formCode) lines.push({ text: `Mẫu số: ${formCode}`, bold: true });
  lines.push({ text: options.title, bold: true });
  const period = clean(options.period);
  if (period) lines.push({ text: `Kỳ báo cáo: ${period}`, bold: false });
  return lines;
}

/** Exact number of rows `writeBookHeader` will add, for computing frozen-pane `ySplit` before streaming. */
export function bookHeaderRowCount(options: BookExportHeaderOptions): number {
  return buildHeaderLines(options).length;
}

/** Writes the unit header block and report title/period at the top of an accounting worksheet. */
export function writeBookHeader(sheet: ExcelJS.Worksheet, options: BookExportHeaderOptions): number {
  const col = options.col ?? 1;
  const lines = buildHeaderLines(options);
  for (const line of lines) {
    const row = sheet.addRow([]);
    writeText(row.getCell(col), line.text);
    if (line.notice) row.font = { bold: true, color: { argb: NOTICE_COLOR } };
    else if (line.bold) row.font = { bold: true };
    if (options.commit) row.commit();
  }
  return lines.length;
}

/** Picks three strictly increasing 1-based column indices for the three signature columns. */
export function signatureColumns(columnCount: number): [number, number, number] {
  const total = Math.max(3, Math.trunc(columnCount));
  return [1, Math.ceil(total / 2), total];
}

/** Writes the Vietnamese accounting date line and three signature blocks below the table. */
export function writeBookSignatureFooter(sheet: ExcelJS.Worksheet, options: BookExportFooterOptions): number {
  const [col1, col2, col3] = signatureColumns(options.columnCount);

  const blank = sheet.addRow([]);
  if (options.commit) blank.commit();

  const dateRow = sheet.addRow([]);
  writeText(dateRow.getCell(col3), BOOK_SIGNATURE_DATE_LINE);
  dateRow.font = { italic: true };
  if (options.commit) dateRow.commit();

  const roleRow = sheet.addRow([]);
  writeText(roleRow.getCell(col1), BOOK_SIGNATURE_ROLES[0]);
  writeText(roleRow.getCell(col2), BOOK_SIGNATURE_ROLES[1]);
  writeText(roleRow.getCell(col3), BOOK_SIGNATURE_ROLES[2]);
  roleRow.font = { bold: true };
  if (options.commit) roleRow.commit();

  const hintRow = sheet.addRow([]);
  writeText(hintRow.getCell(col1), BOOK_SIGNATURE_HINTS[0]);
  writeText(hintRow.getCell(col2), BOOK_SIGNATURE_HINTS[1]);
  writeText(hintRow.getCell(col3), BOOK_SIGNATURE_HINTS[2]);
  hintRow.font = { italic: true };
  if (options.commit) hintRow.commit();

  return BOOK_SIGNATURE_ROW_COUNT;
}
