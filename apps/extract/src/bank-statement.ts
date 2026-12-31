// SPDX-License-Identifier: AGPL-3.0-only
// A bank statement as .xlsx, an old .xls (#13830) or CSV (#2142): the account number above the lines and the lines under the header, read in
// the sandbox like the tax portal's list. The columns are found by the header detection the browser import uses
// (@ludy/l10n-vn, bank-statement-sheet.ts), so an .xlsx or UTF-8 file reads the same way in both (the browser takes no old .xls). What it returns is cells of text; the
// finance module judges them (dates, amounts, duplicates) exactly as it does a browser import's.
//
// A file that is no statement (another kind of workbook, a ZIP of documents, text without a date and an amount column)
// is an answer, not a failure: recognized is false, and the worker goes on to treat the file as it did before, so an
// archive of invoices is still opened as one. Only a statement past the line cap is flagged apart (tooMany).
import { EXTRACT_LIMITS, type ExtractedBankStatement } from '@ludy/extract-contract';
import { findAccountNumber, findColumns, parseCsv, readStatementSheet, type StatementCell } from '@ludy/l10n-vn';
import { isLegacyWorkbook } from './legacy-xls.ts';
import { decodeText } from './win1258.ts';
import { readSheetAt, serialToDate, XlsxError } from './xlsx.ts';

const NONE: ExtractedBankStatement = { recognized: false, accountNumber: null, tooMany: false, rows: [], skipped: [], skippedCount: 0 };

// The cells of the workbook's sheet at a 0-based position, a date cell as its calendar day (the sheet's own date system decides it), every
// other cell as the text it holds. null when the bytes are not a workbook or it has no such sheet.
// 'broken' is a sheet that could not be read (a part that is corrupt, or more rows than the reader takes); null is no such sheet, the end of the workbook, or bytes that are no workbook.
function workbookSheet(bytes: Uint8Array, index: number): { name: string; grid: Map<number, Map<number, StatementCell>> } | 'broken' | null {
  let sheet;
  try {
    sheet = readSheetAt(bytes, index);
  } catch (error) {
    if (error instanceof XlsxError) return index === 0 ? null : 'broken';
    throw error;
  }
  if (!sheet) return null;
  const grid = new Map<number, Map<number, StatementCell>>();
  for (const row of sheet.rows) {
    const cells = new Map<number, StatementCell>();
    for (const [col, cell] of row.cells) {
      if (cell.kind === 'date') cells.set(col, { kind: 'text', value: serialToDate(cell.value, sheet.date1904) ?? cell.value });
      else {
        // An all-zero number format shows the leading zeros the stored digits lack (an account number, #2484); the statement reader takes them for the counterparty account only.
        const shown = cell.kind === 'number' && cell.pad !== undefined && /^\d+$/.test(cell.value) && cell.value.length < cell.pad ? cell.value.padStart(cell.pad, '0') : undefined;
        cells.set(col, { kind: cell.kind === 'number' ? 'number' : 'text', value: cell.value, ...(shown === undefined ? {} : { shown }) });
      }
    }
    grid.set(row.rowNo, cells);
  }
  return { name: sheet.name, grid };
}

function workbookGrid(bytes: Uint8Array): Map<number, Map<number, StatementCell>> | null {
  const sheet = workbookSheet(bytes, 0);
  return sheet === null || sheet === 'broken' ? null : sheet.grid;
}

// UTF-8, UTF-16 with its byte order mark (Excel's "Unicode text") or Windows-1258; null for bytes that are not text.
function csvGrid(bytes: Uint8Array): Map<number, Map<number, StatementCell>> | null {
  const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe;
  // A binary file has NUL bytes in its first kilobytes; UTF-16 text has them by design.
  if (!utf16 && bytes.subarray(0, 4096).includes(0)) return null;
  const text = decodeText(bytes);
  return text === null ? null : parseCsv(text);
}

// A workbook (.xlsx, or one of the old .xls forms) by its content; anything else is read as CSV.
const isWorkbook = (bytes: Uint8Array): boolean => (bytes[0] === 0x50 && bytes[1] === 0x4b) || isLegacyWorkbook(bytes);

const cellOut = (cell: StatementCell | undefined) =>
  cell === undefined ? null : { kind: cell.kind === 'number' ? ('number' as const) : ('text' as const), value: cell.value.slice(0, EXTRACT_LIMITS.maxStatementCellChars) };

// The grid of a workbook's first sheet or of a CSV file, by the file's first bytes; null when the bytes are neither (shared with the marketplace order report's reader).
export function readSheetGrid(bytes: Uint8Array): Map<number, Map<number, StatementCell>> | null {
  return isWorkbook(bytes) ? workbookGrid(bytes) : csvGrid(bytes);
}

// The grids of a workbook's first sheets (at most maxSheets), or the one grid of a CSV file; empty when the bytes are neither. A marketplace's income report keeps its per-order table on a
// later sheet, behind a summary.
export function readSheetGrids(bytes: Uint8Array, maxSheets: number): Array<{ name: string | null; grid: Map<number, Map<number, StatementCell>> }> {
  if (!isWorkbook(bytes)) {
    const grid = csvGrid(bytes);
    return grid ? [{ name: null, grid }] : [];
  }
  const sheets: Array<{ name: string | null; grid: Map<number, Map<number, StatementCell>> }> = [];
  for (let index = 0; index < maxSheets; index += 1) {
    const sheet = workbookSheet(bytes, index);
    if (sheet === null) break;
    // A sheet that cannot be read is passed over: the table may be on the next one.
    if (sheet === 'broken') continue;
    sheets.push(sheet);
  }
  return sheets;
}

export function readBankStatement(bytes: Uint8Array): ExtractedBankStatement {
  const grid = readSheetGrid(bytes);
  if (!grid) return NONE;
  const mapping = findColumns(grid);
  if (!mapping) return NONE;
  const accountNumber = findAccountNumber(grid, mapping.headerRow);
  const sheet = readStatementSheet(grid, mapping, EXTRACT_LIMITS.maxStatementRows, EXTRACT_LIMITS.maxStatementSkipped);
  if (sheet === null) return { recognized: true, accountNumber, tooMany: true, rows: [], skipped: [], skippedCount: 0 };
  // A header with neither dated lines nor skipped amount rows is no statement of anything.
  if (sheet.lines.length === 0 && sheet.skippedCount === 0) return NONE;
  return {
    recognized: true,
    accountNumber,
    tooMany: false,
    rows: sheet.lines.map((line) => ({
      rowNo: line.rowNo,
      date: line.date,
      description: line.description,
      reference: line.reference,
      counterpartyAccount: line.counterpartyAccount,
      moneyIn: cellOut(line.moneyIn),
      moneyOut: cellOut(line.moneyOut),
      balance: cellOut(line.balance),
    })),
    skipped: sheet.skipped,
    skippedCount: sheet.skippedCount,
  };
}
