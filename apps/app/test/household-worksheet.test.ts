// SPDX-License-Identifier: AGPL-3.0-only
// The request that downloads a household return worksheet (#5324): a POST whose JSON body is the screen's input, and a path with no query, so the typed amounts and the split by trade never reach a URL; and the screen
// builds every download through it (its source names no export URL with a query string).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { cnkdAvailableFrom, cnkdDefaultMonth, cnkdDefaultPeriod, cnkdQuarterOpen, worksheetRequest } from '../src/lib/household-worksheet.ts';

describe('the household worksheet download request', () => {
  it('posts the input as a JSON body to a path with no query', () => {
    const input = { legalEntityId: '11111111-1111-4111-8111-111111111111', year: 2026, withheld: '10000000', prepaid: '50000000', noPaymentRevenue: '0' };
    const [path, init] = worksheetRequest('/api/export/household-qtt.xlsx', input);
    expect(path).toBe('/api/export/household-qtt.xlsx');
    expect(path).not.toContain('?');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'content-type': 'application/json' });
    expect(JSON.parse(String(init.body))).toEqual(input);
    // Nothing the household typed is in the path.
    expect(path).not.toContain('10000000');
  });

  it('carries the split by trade as an array, not as text in a URL', () => {
    const input = { legalEntityId: '11111111-1111-4111-8111-111111111111', year: 2026, quarter: 4, split: [{ trade: 'goods', revenue: '1000000' }, { trade: 'services', revenue: '600000' }], deductionTrade: 'goods' };
    const [path, init] = worksheetRequest('/api/export/household-cnkd.xlsx', input);
    expect(path).toBe('/api/export/household-cnkd.xlsx');
    expect(JSON.parse(String(init.body))).toEqual(input);
  });

  it('is the only way the household screen asks for a worksheet file: no export URL with a query string is left in it', () => {
    const source = readFileSync(fileURLToPath(new URL('../src/routes/household.tsx', import.meta.url)), 'utf8');
    expect(source).toContain("worksheetRequest('/api/export/household-qtt.xlsx'");
    expect(source).toContain("worksheetRequest('/api/export/household-cnkd.xlsx'");
    expect(source).not.toMatch(/household-(qtt|cnkd)\.xlsx\?/);
    expect(source).not.toMatch(/URLSearchParams[^\n]*legalEntityId/);
  });
});

describe('the 01/CNKD file of a quarter that has not ended (#3217)', () => {
  it('is open until the quarter\'s last day included, and ended from the day after it', () => {
    expect(cnkdQuarterOpen('2026-12-31', '2026-10-01')).toBe(true);
    expect(cnkdQuarterOpen('2026-12-31', '2026-12-31')).toBe(true);
    expect(cnkdQuarterOpen('2026-12-31', '2027-01-01')).toBe(false);
    expect(cnkdQuarterOpen('2026-09-30', '2026-12-06')).toBe(false);
  });

  it('opens the day after the last day, across a month, a year and a leap day', () => {
    expect(cnkdAvailableFrom('2026-09-30')).toBe('2026-10-01');
    expect(cnkdAvailableFrom('2026-12-31')).toBe('2027-01-01');
    expect(cnkdAvailableFrom('2028-02-29')).toBe('2028-03-01');
    expect(cnkdAvailableFrom('2026-03-31')).toBe('2026-04-01');
  });
});

describe('the quarter the 01/CNKD card opens on (#6872)', () => {
  it('is the last quarter that has ended, across a year end', () => {
    expect(cnkdDefaultPeriod('2026-12-06')).toEqual({ year: 2026, quarter: 3 });
    expect(cnkdDefaultPeriod('2026-10-01')).toEqual({ year: 2026, quarter: 3 });
    expect(cnkdDefaultPeriod('2026-09-30')).toEqual({ year: 2026, quarter: 2 });
    expect(cnkdDefaultPeriod('2026-07-01')).toEqual({ year: 2026, quarter: 2 });
    expect(cnkdDefaultPeriod('2027-01-01')).toEqual({ year: 2026, quarter: 4 });
    expect(cnkdDefaultPeriod('2026-04-01')).toEqual({ year: 2026, quarter: 1 });
    expect(cnkdDefaultPeriod('2027-05-20')).toEqual({ year: 2027, quarter: 1 });
  });

  it('opens on the quarter of today while no quarter the rules cover has ended yet (2026 is the first year)', () => {
    expect(cnkdDefaultPeriod('2026-02-10')).toEqual({ year: 2026, quarter: 1 });
    expect(cnkdDefaultPeriod('2025-11-01')).toEqual({ year: 2025, quarter: 4 });
  });
});

describe('the month the 01/CNKD card selects when switching to monthly (#6875)', () => {
  it('is the last month that has ended, across a year end', () => {
    expect(cnkdDefaultMonth('2026-12-06')).toEqual({ year: 2026, month: 11 });
    expect(cnkdDefaultMonth('2026-10-01')).toEqual({ year: 2026, month: 9 });
    expect(cnkdDefaultMonth('2027-01-01')).toEqual({ year: 2026, month: 12 });
    expect(cnkdDefaultMonth('2026-02-01')).toEqual({ year: 2026, month: 1 });
  });

  it('stays on January 2026 while no 2026 month has ended yet', () => {
    expect(cnkdDefaultMonth('2026-01-15')).toEqual({ year: 2026, month: 1 });
    expect(cnkdDefaultMonth('2025-11-01')).toEqual({ year: 2025, month: 11 });
  });
});
