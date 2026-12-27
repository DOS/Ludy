// SPDX-License-Identifier: AGPL-3.0-only
// Plain-text .xlsx workbook extractor for inbox file summaries (#9833).
// Runs inside crove-extract's sandboxed parser process: reuses readSheetAt() with strict sheet, row, column,
// and character limits so untrusted customer spreadsheets stay bounded in time and memory.
import { EXTRACT_LIMITS } from '@ludy/extract-contract';
import { parseCsv } from '@ludy/l10n-vn';
import { XlsxError, readSheetAt, serialToDate, type SheetCell, type XlsxLimits } from './xlsx.ts';

const XLSX_TEXT_LIMITS: XlsxLimits = {
  maxPartBytes: 16 * 1024 * 1024,
  maxTotalBytes: 32 * 1024 * 1024,
  maxRows: 500,
  maxColumns: 32,
  maxCellChars: 500,
  truncateRows: true,
};

function formatCell(cell: SheetCell, date1904: boolean): string {
  let value = cell.value;
  if (cell.kind === 'date') {
    value = serialToDate(cell.value, date1904) ?? cell.value;
  } else if (cell.kind === 'number' && cell.pad && /^\d+$/.test(cell.value)) {
    value = cell.value.padStart(cell.pad, '0');
  }
  return value.replace(/\s+/g, ' ').trim();
}

export function readCsvText(bytes: Uint8Array): { text: string; sheets: number; truncated: boolean } {
  const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe;
  if (!utf16 && bytes.includes(0)) {
    throw new XlsxError('Tệp CSV chứa ký tự rỗng (NUL), bị từ chối');
  }
  let decoded: string;
  try {
    decoded = new TextDecoder(utf16 ? 'utf-16le' : 'utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new XlsxError('Tệp CSV không phải bảng mã UTF-8 hợp lệ');
  }
  const grid = parseCsv(decoded);
  const lines: string[] = ['[Sheet: CSV]'];
  const rowNos = [...grid.keys()].sort((a, b) => a - b);
  let renderedRows = 0;
  let nonEmptyRows = 0;
  let truncated = false;
  for (const rowNo of rowNos) {
    const cells = grid.get(rowNo);
    if (!cells || cells.size === 0) continue;
    const cols = [...cells.keys()].sort((a, b) => a - b);
    const highestCol = cols[cols.length - 1] ?? -1;
    if (highestCol < 0) continue;
    nonEmptyRows += 1;
    if (renderedRows >= XLSX_TEXT_LIMITS.maxRows) {
      truncated = true;
      continue;
    }
    if (highestCol >= XLSX_TEXT_LIMITS.maxColumns) {
      truncated = true;
    }
    const lastCol = Math.min(highestCol, XLSX_TEXT_LIMITS.maxColumns - 1);
    const rendered: string[] = [];
    let hasValue = false;
    for (let col = 0; col <= lastCol; col += 1) {
      const cell = cells.get(col);
      const normalized = cell ? cell.value.replace(/\s+/g, ' ').trim() : '';
      if (normalized.length > XLSX_TEXT_LIMITS.maxCellChars) truncated = true;
      const text = normalized.slice(0, XLSX_TEXT_LIMITS.maxCellChars);
      if (text !== '') hasValue = true;
      rendered.push(text);
    }
    if (hasValue) {
      lines.push(rendered.join(' | '));
      renderedRows += 1;
    }
  }
  const joined = lines.length > 1 ? lines.join('\n') : '';
  if (joined.length > EXTRACT_LIMITS.maxTextChars) {
    truncated = true;
  }
  const text = joined.slice(0, EXTRACT_LIMITS.maxTextChars);
  return { text, sheets: 1, truncated: truncated || nonEmptyRows > renderedRows };
}

export function readXlsxText(bytes: Uint8Array): { text: string; sheets: number; truncated: boolean } {
  const sections: string[] = [];
  let totalChars = 0;
  let sheets = 0;
  let truncated = false;
  const maxChars = EXTRACT_LIMITS.maxTextChars;
  for (let idx = 0; idx < EXTRACT_LIMITS.maxXlsxTextSheets; idx++) {
    const sheet = readSheetAt(bytes, idx, XLSX_TEXT_LIMITS);
    if (!sheet) break;
    sheets++;
    if (sheet.truncated) truncated = true;
    const lines: string[] = [];
    const header = sheet.name.trim() ? `[Sheet: ${sheet.name.replace(/\s+/g, ' ').trim()}]` : `[Sheet ${idx + 1}]`;
    lines.push(header);
    for (const row of sheet.rows) {
      if (row.cells.size === 0) continue;
      const cols = [...row.cells.keys()].sort((a, b) => a - b);
      const highestCol = cols[cols.length - 1] ?? -1;
      if (highestCol < 0) continue;
      const lastCol = Math.min(highestCol, XLSX_TEXT_LIMITS.maxColumns - 1);
      const rendered: string[] = [];
      let hasValue = false;
      for (let col = 0; col <= lastCol; col += 1) {
        const cell = row.cells.get(col);
        const text = cell ? formatCell(cell, sheet.date1904) : '';
        if (text !== '') hasValue = true;
        rendered.push(text);
      }
      if (hasValue) lines.push(rendered.join(' | '));
    }
    if (lines.length <= 1) continue;
    const block = lines.join('\n');
    const remaining = maxChars - totalChars - (sections.length > 0 ? 2 : 0);
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    if (block.length > remaining) {
      sections.push(block.slice(0, remaining));
      totalChars = maxChars;
      truncated = true;
      break;
    }
    sections.push(block);
    totalChars += block.length + (sections.length > 1 ? 2 : 0);
  }
  if (!truncated && sheets === EXTRACT_LIMITS.maxXlsxTextSheets) {
    try {
      const extraSheet = readSheetAt(bytes, EXTRACT_LIMITS.maxXlsxTextSheets, { ...XLSX_TEXT_LIMITS, maxRows: 1 });
      if (extraSheet) truncated = true;
    } catch (err) {
      if (err instanceof XlsxError) truncated = true;
      else throw err;
    }
  }
  return { text: sections.join('\n\n').slice(0, maxChars), sheets, truncated };
}
