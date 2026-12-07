// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain and Excel workbook unit tests for the monthly 01/CNKD worksheet (#6875, Decree 68/2026 Art. 10.1 & Art. 8.3.b).
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { zHouseholdCnkdGet, type HouseholdCnkd } from '@ludy/kernel-contract';
import { cnkdPeriodEnded, cnkdPeriodSpec } from '../src/domain/household-cnkd.ts';
import { buildCnkdWorkbook } from '../src/household-export.ts';

const ENTITY = '00000000-0000-4000-8000-000000000001';

const monthlySheet = (over: Partial<HouseholdCnkd> = {}): HouseholdCnkd => ({
  method: 'percentage',
  pitHeld: false,
  period: { year: 2026, month: 3, from: '2026-03-01', to: '2026-03-31', dueDate: '2026-04-20' },
  household: { name: 'Hộ kinh doanh Minh Anh', taxCode: '001234567890', representativeName: 'Nguyễn Minh Anh' },
  form: { form: '01/CNKD', version: '2026.2', name: 'Tờ khai thuế đối với hộ kinh doanh (01/CNKD)', status: 'confirmed' },
  revenue: '5000000000',
  lines: [{ trade: 'goods', revenue: '5000000000', vatPercent: '1', pitPercent: '0.5', vat: '50000000', pit: '25000000' }],
  unassigned: '0',
  totals: { revenue: '5000000000', vat: '50000000', pit: '25000000', tax: '75000000' },
  vatCut: { answer: 'no', percent: '20.0000', applied: false, lines: [{ trade: 'goods', cut: '0', vatPayable: '50000000' }], total: { cut: '0', vatPayable: '50000000' }, ifEligible: null },
  yearToDate: {
    year: 2026,
    revenueToDate: '15000000000',
    revenueBefore: '10000000000',
    threshold: { amount: '1000000000', effectiveFrom: '2026-01-01', status: 'confirmed' },
    crossed: true,
    deductionTrade: 'goods',
    deductionAllocation: [{ trade: 'goods', amount: '1000000000' }],
    deductionMode: 'default',
    deductionNeeded: false,
    deductionShort: false,
    payable: { vatBefore: '50000000', vatCut: '0', vat: '50000000', pitBefore: '25000000', pitCut: '0', pit: '25000000' },
    pitCut: { percent: '30.0000', ceiling: '10000000000', applied: false },
  },
  withheld: { total: '0', settlements: [] },
  platformWithheldRevenue: '0',
  exempt: '0',
  due: '75000000',
  overpaid: '0',
  unconfirmed: [],
  commentary: false,
  ...over,
});

describe('zHouseholdCnkdGet period validation (#6875)', () => {
  it('accepts either quarter or month and refuses both or neither', () => {
    expect(zHouseholdCnkdGet.safeParse({ legalEntityId: ENTITY, year: 2026, quarter: 2 }).success).toBe(true);
    expect(zHouseholdCnkdGet.safeParse({ legalEntityId: ENTITY, year: 2026, month: 1 }).success).toBe(true);
    expect(zHouseholdCnkdGet.safeParse({ legalEntityId: ENTITY, year: 2026, month: 12 }).success).toBe(true);
    expect(zHouseholdCnkdGet.safeParse({ legalEntityId: ENTITY, year: 2026 }).success).toBe(false);
    expect(zHouseholdCnkdGet.safeParse({ legalEntityId: ENTITY, year: 2026, quarter: 1, month: 3 }).success).toBe(false);
    expect(zHouseholdCnkdGet.safeParse({ legalEntityId: ENTITY, year: 2026, month: 0 }).success).toBe(false);
    expect(zHouseholdCnkdGet.safeParse({ legalEntityId: ENTITY, year: 2026, month: 13 }).success).toBe(false);
  });
});

describe('cnkdPeriodSpec (#6875)', () => {
  it('resolves monthly bounds (including leap February) and 20th-of-next-month due date with working-day shift', () => {
    const mar = cnkdPeriodSpec({ year: 2026, month: 3 });
    expect(mar).toEqual({
      kind: 'month',
      periodKey: '2026-03',
      year: 2026,
      month: 3,
      from: '2026-03-01',
      to: '2026-03-31',
      // 2026-04-20 is Monday (working day).
      dueDate: '2026-04-20',
    });

    const febNonLeap = cnkdPeriodSpec({ year: 2026, month: 2 });
    expect(febNonLeap.from).toBe('2026-02-01');
    expect(febNonLeap.to).toBe('2026-02-28');
    // 2026-03-20 is Friday.
    expect(febNonLeap.dueDate).toBe('2026-03-20');

    const febLeap = cnkdPeriodSpec({ year: 2028, month: 2 });
    expect(febLeap.from).toBe('2028-02-01');
    expect(febLeap.to).toBe('2028-02-29');
    expect(febLeap.dueDate).toBe('2028-03-20');

    // May 2026 -> 2026-06-20 is Saturday, so working-day rule moves it to Monday 2026-06-22.
    const may = cnkdPeriodSpec({ year: 2026, month: 5 });
    expect(may.dueDate).toBe('2026-06-22');

    // December rolls over to January 20 of the next year.
    const dec = cnkdPeriodSpec({ year: 2026, month: 12 });
    expect(dec).toEqual({
      kind: 'month',
      periodKey: '2026-12',
      year: 2026,
      month: 12,
      from: '2026-12-01',
      to: '2026-12-31',
      dueDate: '2027-01-20',
    });
  });

  it('keeps quarterly bounds and due date (last day of the first month after the quarter)', () => {
    const q3 = cnkdPeriodSpec({ year: 2026, quarter: 3 });
    expect(q3.kind).toBe('quarter');
    expect(q3.periodKey).toBe('2026-Q3');
    expect(q3.from).toBe('2026-07-01');
    expect(q3.to).toBe('2026-09-30');
    // 2026-10-31 is Saturday -> Monday 2026-11-02.
    expect(q3.dueDate).toBe('2026-11-02');
  });

  it('checks period end boundary for unfinished-month export guard', () => {
    expect(cnkdPeriodEnded('2026-03-31', '2026-03-15')).toBe(false);
    expect(cnkdPeriodEnded('2026-03-31', '2026-03-31')).toBe(false);
    expect(cnkdPeriodEnded('2026-03-31', '2026-04-01')).toBe(true);
  });
});

describe('buildCnkdWorkbook monthly header (#6875)', () => {
  it('writes a Vietnamese monthly period header and title for a monthly 01/CNKD worksheet', async () => {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load((await buildCnkdWorkbook(monthlySheet())) as unknown as ArrayBuffer);
    const sheet = workbook.getWorksheet('01-CNKD');
    if (!sheet) throw new Error('missing 01-CNKD sheet');
    const all: string[] = [];
    sheet.eachRow((row) => row.eachCell((cell) => all.push(String(cell.value))));
    expect(all).toContain('Kỳ tính thuế: Tháng 03/2026 (từ 01/03/2026 đến 31/03/2026)');
    expect(all).toContain('Doanh thu lũy kế từ đầu năm');
    expect(all).toContain('Số thuế còn phải nộp');
  });

  it('still refuses to build an Excel workbook when provisional PIT is held on the income method', async () => {
    await expect(buildCnkdWorkbook(monthlySheet({ method: 'income', pitHeld: true }))).rejects.toThrow('provisional PIT held');
  });
});
