// SPDX-License-Identifier: AGPL-3.0-only
// Opening stock from Excel (#6762): 3-column template (code, quantity, unit cost) and safe browser-side parser
// using the built-in .xlsx reader. Keeps every numeric value as text, never floating-point JS numbers.
import { STOCK_OPENING_MAX_LINES, normalizeAmountText } from '@ludy/kernel-contract';
import { writeWorkbook, type SheetCell, type SheetRows } from './xlsx.ts';

export const STOCK_OPENING_HEADERS_VI = ['Mã hàng', 'Số lượng', 'Đơn giá'] as const;
export const STOCK_OPENING_HEADERS_EN = ['Code', 'Quantity', 'Unit cost'] as const;
export const STOCK_OPENING_SHEET = 'Tồn kho đầu kỳ';

const MAX_CELL = 50;

export interface StockOpeningSheetRow {
  rowNo: number;
  code: string;
  quantity: string;
  unitCost: string;
}

export type StockOpeningSheetProblem = 'empty' | 'too_many';
export type StockOpeningSheetImport =
  | { ok: true; rows: StockOpeningSheetRow[] }
  | { ok: false; problem: StockOpeningSheetProblem };

// Builds a 3-column .xlsx template pre-filled with the entity's eligible item codes (blank quantity and unit cost).
export function buildStockOpeningTemplate(items: ReadonlyArray<{ code: string }>): Uint8Array {
  return writeWorkbook([
    {
      name: STOCK_OPENING_SHEET,
      widths: [24, 18, 22],
      headerRows: 1,
      rows: [[...STOCK_OPENING_HEADERS_VI], ...items.map((item) => [item.code, '', ''])],
      textColumns: [0],
      amountColumns: [1, 2],
      formattedBlankRows: 20,
    },
  ]);
}

const normalizeHeader = (text: string): string => text.normalize('NFC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('vi');

function isHeaderRow(row: Map<number, SheetCell> | undefined): boolean {
  if (!row) return false;
  const c0 = normalizeHeader(row.get(0)?.value ?? '');
  const c1 = normalizeHeader(row.get(1)?.value ?? '');
  const c2 = normalizeHeader(row.get(2)?.value ?? '');
  const viMatch =
    c0 === normalizeHeader(STOCK_OPENING_HEADERS_VI[0]) &&
    c1 === normalizeHeader(STOCK_OPENING_HEADERS_VI[1]) &&
    c2 === normalizeHeader(STOCK_OPENING_HEADERS_VI[2]);
  const enMatch =
    c0 === normalizeHeader(STOCK_OPENING_HEADERS_EN[0]) &&
    c1 === normalizeHeader(STOCK_OPENING_HEADERS_EN[1]) &&
    c2 === normalizeHeader(STOCK_OPENING_HEADERS_EN[2]);
  if (viMatch || enMatch) return true;
  // Also recognize common header variants where col 1 and col 2 are non-numeric labels (e.g. "SKU", "Qty", "Cost").
  const looksLikeLabel = (cell: SheetCell | undefined): boolean => {
    if (!cell || cell.kind === 'number') return false;
    const trimmed = cell.value.trim();
    return trimmed !== '' && !/^[+-]?\d/.test(trimmed);
  };
  return looksLikeLabel(row.get(1)) && looksLikeLabel(row.get(2));
}

function cellNumberText(cell: SheetCell | undefined): string {
  if (!cell) return '';
  if (cell.kind === 'number') {
    const trimmed = cell.value.trim();
    return trimmed.length > MAX_CELL ? '?' : trimmed;
  }
  const normalized = normalizeAmountText(cell.value);
  if (normalized.length > MAX_CELL || /[eE]/.test(normalized)) return '?';
  return normalized;
}

// Reads a 3-column sheet (code, quantity, unit cost) into text rows. Accepts Vietnamese headers, English headers, or headerless rows.
export function parseStockOpeningSheet(sheet: SheetRows): StockOpeningSheetImport {
  const rowNumbers = [...sheet.keys()].sort((a, b) => a - b);
  if (rowNumbers.length === 0) return { ok: false, problem: 'empty' };
  const firstRowNo = rowNumbers[0] as number;
  const skipFirst = isHeaderRow(sheet.get(firstRowNo));
  const rows: StockOpeningSheetRow[] = [];
  for (const rowNo of rowNumbers) {
    if (skipFirst && rowNo === firstRowNo) continue;
    const cells = sheet.get(rowNo);
    const code = (cells?.get(0)?.value.trim() ?? '').slice(0, MAX_CELL);
    const quantity = cellNumberText(cells?.get(1));
    const unitCost = cellNumberText(cells?.get(2));
    // Skip blank rows or template rows where only code is pre-filled without quantity or unit cost.
    if (code === '' && quantity === '' && unitCost === '') continue;
    if (code !== '' && quantity === '' && unitCost === '') continue;
    if (rows.length === STOCK_OPENING_MAX_LINES) return { ok: false, problem: 'too_many' };
    rows.push({ rowNo, code, quantity, unitCost });
  }
  return rows.length === 0 ? { ok: false, problem: 'empty' } : { ok: true, rows };
}
