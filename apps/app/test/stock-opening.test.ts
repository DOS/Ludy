// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for 3-column opening stock .xlsx template and parser (#6762).
import { describe, expect, it } from 'vitest';
import {
  STOCK_OPENING_HEADERS_EN,
  STOCK_OPENING_HEADERS_VI,
  buildStockOpeningTemplate,
  parseStockOpeningSheet,
} from '../src/lib/stock-opening.ts';
import { readFirstSheet, writeWorkbook, type SheetCell, type SheetRows } from '../src/lib/xlsx.ts';

function sheetFrom(rows: Array<Array<SheetCell | string>>): SheetRows {
  const out: SheetRows = new Map();
  rows.forEach((cols, rIdx) => {
    const map = new Map<number, SheetCell>();
    cols.forEach((cell, cIdx) => {
      map.set(cIdx, typeof cell === 'string' ? { kind: 'text', value: cell } : cell);
    });
    out.set(rIdx + 1, map);
  });
  return out;
}

describe('opening stock xlsx parser (#6762)', () => {
  it('parses a 3-column sheet with Vietnamese headers and skips blank or unfilled template rows', () => {
    const sheet = sheetFrom([
      [...STOCK_OPENING_HEADERS_VI],
      ['SP01', { kind: 'number', value: '10' }, { kind: 'number', value: '150000' }],
      ['SP02', '', ''],
      ['', '', ''],
      ['SP03', '2.5', '40,000'],
    ]);
    expect(parseStockOpeningSheet(sheet)).toEqual({
      ok: true,
      rows: [
        { rowNo: 2, code: 'SP01', quantity: '10', unitCost: '150000' },
        { rowNo: 5, code: 'SP03', quantity: '2.5', unitCost: '40000' },
      ],
    });
  });

  it('parses English headers and headerless 3-column sheets', () => {
    const enSheet = sheetFrom([
      [...STOCK_OPENING_HEADERS_EN],
      ['SKU-A', { kind: 'number', value: '5' }, { kind: 'number', value: '200000' }],
    ]);
    expect(parseStockOpeningSheet(enSheet)).toEqual({
      ok: true,
      rows: [{ rowNo: 2, code: 'SKU-A', quantity: '5', unitCost: '200000' }],
    });

    const headerless = sheetFrom([
      ['SKU-B', { kind: 'number', value: '12' }, { kind: 'number', value: '50000' }],
      ['SKU-C', '3', '75000'],
    ]);
    expect(parseStockOpeningSheet(headerless)).toEqual({
      ok: true,
      rows: [
        { rowNo: 1, code: 'SKU-B', quantity: '12', unitCost: '50000' },
        { rowNo: 2, code: 'SKU-C', quantity: '3', unitCost: '75000' },
      ],
    });
  });

  it('returns empty problem when no filled rows exist', () => {
    const onlyHeaders = sheetFrom([[...STOCK_OPENING_HEADERS_VI], ['SP01', '', '']]);
    expect(parseStockOpeningSheet(onlyHeaders)).toEqual({ ok: false, problem: 'empty' });
    expect(parseStockOpeningSheet(new Map())).toEqual({ ok: false, problem: 'empty' });
  });

  it('round-trips a filled workbook through buildStockOpeningTemplate and readFirstSheet', async () => {
    const templateBytes = buildStockOpeningTemplate([{ code: 'HH01' }]);
    const templateSheet = await readFirstSheet(templateBytes, { refuseMacros: true, refuseFormulas: true });
    expect(parseStockOpeningSheet(templateSheet)).toEqual({ ok: false, problem: 'empty' });

    const filledBytes = writeWorkbook([
      {
        name: 'Tồn kho đầu kỳ',
        widths: [20, 15, 20],
        headerRows: 1,
        rows: [
          [...STOCK_OPENING_HEADERS_VI],
          ['HH01', '100', '500000'],
          ['HH02', '25', '2000000'],
        ],
      },
    ]);
    const filledSheet = await readFirstSheet(filledBytes, { refuseMacros: true, refuseFormulas: true });
    expect(parseStockOpeningSheet(filledSheet)).toEqual({
      ok: true,
      rows: [
        { rowNo: 2, code: 'HH01', quantity: '100', unitCost: '500000' },
        { rowNo: 3, code: 'HH02', quantity: '25', unitCost: '2000000' },
      ],
    });
  });
});
