// Bank statements (issue #326): reading a bank's Excel or CSV export in the browser and finding its columns by their
// headers, so any bank's file can be imported without a preset. Cells go to the kernel as text (number cells as
// stored, amounts typed as text made plain by normalizeStatementAmount); the finance module decides every rule. The
// header detection and the CSV reading are shared with the sandbox that reads a statement sent by email (#2142).
import { BANK_IMPORT_MAX_ROWS, statementAmountText, vietnamMonth, type BankStatementRow, type SkippedStatementRow } from '@ludy/kernel-contract';
import { parseCsv, readStatementSheet, type StatementCell, type StatementGrid, type StatementMapping } from '@ludy/l10n-vn';
import { readFirstSheet, type SheetRows } from './xlsx.ts';

export { STATEMENT_COLUMNS, findColumns, headerKey, headerLabels, parseCsv, type StatementColumn, type StatementMapping } from '@ludy/l10n-vn';

export interface ParsedStatementRows {
  rows: BankStatementRow[];
  skipped: SkippedStatementRow[];
  skippedCount: number;
}

// An all-zero number format shows the leading zeros the stored digits lack (an account number, #2484, #6384); the
// statement reader takes them for the counterparty account only.
function statementGrid(rows: SheetRows): StatementGrid {
  let hasPad = false;
  for (const row of rows.values()) {
    for (const cell of row.values()) {
      if (cell.pad !== undefined) {
        hasPad = true;
        break;
      }
    }
    if (hasPad) break;
  }
  if (!hasPad) return rows;
  const grid = new Map<number, Map<number, StatementCell>>();
  for (const [rowNo, row] of rows) {
    const cells = new Map<number, StatementCell>();
    for (const [col, cell] of row) {
      const shown = cell.kind === 'number' && cell.pad !== undefined && /^\d+$/.test(cell.value) && cell.value.length < cell.pad ? cell.value.padStart(cell.pad, '0') : undefined;
      cells.set(col, shown === undefined ? { kind: cell.kind, value: cell.value } : { kind: cell.kind, value: cell.value, shown });
    }
    grid.set(rowNo, cells);
  }
  return grid;
}

// The lines under the header: every row whose date cell holds a digit, plus bounded samples and the full count of
// dateless rows that hold an amount (#2188). At most BANK_IMPORT_MAX_ROWS; null when the file has more.
export function readStatementRows(rows: SheetRows, mapping: StatementMapping): ParsedStatementRows | null {
  const sheet = readStatementSheet(statementGrid(rows), mapping, BANK_IMPORT_MAX_ROWS);
  if (sheet === null) return null;
  return {
    rows: sheet.lines.map((line) => ({
      rowNo: line.rowNo,
      date: line.date,
      description: line.description,
      moneyIn: statementAmountText(line.moneyIn).slice(0, 50),
      moneyOut: statementAmountText(line.moneyOut).slice(0, 50),
      balance: statementAmountText(line.balance).slice(0, 50),
      reference: line.reference,
      ...(line.counterpartyAccount === '' ? {} : { counterpartyAccount: line.counterpartyAccount }),
    })),
    skipped: sheet.skipped,
    skippedCount: sheet.skippedCount,
  };
}

export function statementRows(rows: SheetRows, mapping: StatementMapping): BankStatementRow[] | null {
  return readStatementRows(rows, mapping)?.rows ?? null;
}

export const MAX_STATEMENT_BYTES = 5 * 1024 * 1024;
export const MAX_PDF_STATEMENT_BYTES = 10 * 1024 * 1024;

export function isPdfStatementFile(file: { name: string; type?: string }): boolean {
  return /\.pdf$/i.test(file.name) || file.type?.toLowerCase() === 'application/pdf';
}

export interface StatementBalanceVerification {
  status: 'verified' | 'mismatch' | 'unknown';
  mismatchCount: number;
}

export function resolveStatementBalanceVerification(options: {
  balanceRowCount: number;
  breakCount: number;
  pdfBalanceVerified?: boolean | undefined;
  pdfBalanceMismatchCount?: number | undefined;
}): StatementBalanceVerification {
  const safeBreaks = Math.max(0, options.breakCount);
  if (options.pdfBalanceVerified !== undefined) {
    const totalMismatch = Math.max(Math.max(0, options.pdfBalanceMismatchCount ?? 0), safeBreaks);
    if (totalMismatch > 0) {
      return { status: 'mismatch', mismatchCount: totalMismatch };
    }
    if (options.pdfBalanceVerified) {
      return { status: 'verified', mismatchCount: 0 };
    }
    return { status: 'unknown', mismatchCount: 0 };
  }
  if (safeBreaks > 0) {
    return { status: 'mismatch', mismatchCount: safeBreaks };
  }
  // At least two balance rows are required for balanceBreaks() to verify a transition.
  if (options.balanceRowCount < 2) {
    return { status: 'unknown', mismatchCount: 0 };
  }
  return { status: 'verified', mismatchCount: 0 };
}

// A picked file as rows: an .xlsx workbook's first sheet, else CSV (UTF-8, or UTF-16 with its byte order mark, as
// Excel saves "Unicode text").
export async function readStatementFile(bytes: Uint8Array, name: string): Promise<SheetRows> {
  if (/\.xlsx$/i.test(name) || (bytes[0] === 0x50 && bytes[1] === 0x4b)) return readFirstSheet(bytes);
  const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe;
  return parseCsv(new TextDecoder(utf16 ? 'utf-16le' : 'utf-8').decode(bytes));
}

// 'YYYY-MM' of the last full month in Vietnam (UTC+7), the month a statement is usually imported for (#3602): in November, 2026-10; in January, December of the year before.
export function lastFullMonth(now: Date = new Date()): string {
  const [year, month] = vietnamMonth(now).split('-').map(Number) as [number, number];
  return month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, '0')}`;
}
