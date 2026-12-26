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

function readCsvText(bytes: Uint8Array): { text: string; sheets: number } {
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
  for (const rowNo of rowNos) {
    if (renderedRows >= XLSX_TEXT_LIMITS.maxRows) break;
    const cells = grid.get(rowNo);
    if (!cells || cells.size === 0) continue;
    const cols = [...cells.keys()].sort((a, b) => a - b).slice(0, XLSX_TEXT_LIMITS.maxColumns);
    const rendered: string[] = [];
    for (const col of cols) {
      const cell = cells.get(col);
      if (!cell) continue;
      const text = cell.value.replace(/\s+/g, ' ').trim().slice(0, XLSX_TEXT_LIMITS.maxCellChars);
      if (text !== '') rendered.push(text);
    }
    if (rendered.length > 0) {
      lines.push(rendered.join(' | '));
      renderedRows += 1;
    }
  }
  const text = lines.length > 1 ? lines.join('\n').slice(0, EXTRACT_LIMITS.maxTextChars) : '';
  return { text, sheets: 1 };
}

export function readXlsxText(bytes: Uint8Array): { text: string; sheets: number } {
  const isZip = bytes.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
  if (!isZip) {
    return readCsvText(bytes);
  }
  const sections: string[] = [];
  let totalChars = 0;
  let sheets = 0;
  const maxChars = EXTRACT_LIMITS.maxTextChars;
  for (let idx = 0; idx < EXTRACT_LIMITS.maxXlsxTextSheets; idx++) {
    const sheet = readSheetAt(bytes, idx, XLSX_TEXT_LIMITS);
    if (!sheet) break;
    sheets++;
    const lines: string[] = [];
    const header = sheet.name.trim() ? `[Sheet: ${sheet.name.replace(/\s+/g, ' ').trim()}]` : `[Sheet ${idx + 1}]`;
    lines.push(header);
    for (const row of sheet.rows) {
      if (row.cells.size === 0) continue;
      const cols = [...row.cells.keys()].sort((a, b) => a - b);
      const rendered: string[] = [];
      for (const col of cols) {
        const cell = row.cells.get(col);
        if (!cell) continue;
        const text = formatCell(cell, sheet.date1904);
        if (text !== '') rendered.push(text);
      }
      if (rendered.length > 0) lines.push(rendered.join(' | '));
    }
    if (lines.length <= 1) continue;
    const block = lines.join('\n');
    const remaining = maxChars - totalChars - (sections.length > 0 ? 2 : 0);
    if (remaining <= 0) break;
    if (block.length > remaining) {
      sections.push(block.slice(0, remaining));
      totalChars = maxChars;
      break;
    }
    sections.push(block);
    totalChars += block.length + (sections.length > 1 ? 2 : 0);
  }
  return { text: sections.join('\n\n').slice(0, maxChars), sheets };
}
