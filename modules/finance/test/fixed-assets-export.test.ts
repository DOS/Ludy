// The register workbook (#919): one sheet, a header row, one row per entry with its accounts, schedule, what was posted
// and what is left. Amounts exact and no text read as a formula, as in the other exports.
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import type { FixedAsset } from '@ludy/kernel-contract';
import { buildFixedAssetsWorkbook } from '../src/index.ts';
import { expectExcelSheetNames } from './sheet-names.ts';

const printer: FixedAsset = {
  id: '01900000-0000-7000-8000-000000000001',
  kind: 'fixed_asset',
  name: 'Máy in văn phòng',
  cost: '36000000',
  assetAccount: '2111',
  accumulatedAccount: '2141',
  expenseAccount: '6422',
  startMonth: '2026-08',
  months: 36,
  lastMonth: '2029-07',
  ended: { month: '2026-10', reason: 'Thanh lý' },
  source: null,
  posted: '2000000',
  postedMonths: 2,
  remaining: '34000000',
  lastPostedMonth: '2026-09',
  disposal: 'done',
};

describe('buildFixedAssetsWorkbook', () => {
  it('writes one row per entry under a header', async () => {
    const bytes = await buildFixedAssetsWorkbook(
      [printer, { ...printer, id: '01900000-0000-7000-8000-000000000002', kind: 'prepaid_cost', name: '=SUM(A1)', assetAccount: '242', accumulatedAccount: null, cost: '12345678901234567', ended: null, posted: '0', postedMonths: 0, remaining: '12345678901234567', lastPostedMonth: null }],
      'demo',
    );
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    expect(workbook.worksheets.map((s) => s.name)).toEqual(['Sổ tài sản']);
    expectExcelSheetNames(workbook);
    const sheet = workbook.getWorksheet('Sổ tài sản');
    const rows = (sheet?.getRows(1, sheet.rowCount) ?? []).map((row) => (row.values as unknown[]).slice(1));
    expect(rows[0]?.[0]).toBe('Loại');
    expect(rows[1]).toEqual(['Tài sản cố định', 'Máy in văn phòng', '2111', '2141', '6422', 36000000, '08/2026', 36, '07/2029', '', '', 2000000, 34000000, '09/2026', 'Từ sau tháng 10/2026: Thanh lý']);
    // A name that looks like a formula stays text; an amount too large for a double stays exact.
    expect(rows[2]?.[0]).toBe('Chi phí trả trước');
    expect(rows[2]?.[1]).toBe('=SUM(A1)');
    expect(rows[2]?.[3]).toBe('');
    expect(rows[2]?.[5]).toBe('12345678901234567');
  });

  it('writes what an asset carried in with the opening balances brought forward, and leaves the cells blank for one that did not (#6763)', async () => {
    const carried: FixedAsset = { ...printer, ended: null, startMonth: '2024-01', months: 60, lastMonth: '2028-12', cost: '120000000', broughtForward: { amount: '48000000', months: 24 }, posted: '4000000', postedMonths: 2, remaining: '68000000', lastPostedMonth: '2026-02' };
    const bytes = await buildFixedAssetsWorkbook([carried, printer], 'demo');
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    const sheet = workbook.getWorksheet('Sổ tài sản');
    const rows = (sheet?.getRows(1, sheet.rowCount) ?? []).map((row) => (row.values as unknown[]).slice(1));
    expect(rows[0]?.slice(9, 12)).toEqual(['Khấu hao lũy kế mang sang', 'Số tháng đã dùng trước sổ', 'Đã khấu hao, phân bổ']);
    expect(rows[1]?.slice(9, 13)).toEqual([48000000, 24, 4000000, 68000000]);
    expect(rows[2]?.slice(9, 11)).toEqual(['', '']);
  });
});
