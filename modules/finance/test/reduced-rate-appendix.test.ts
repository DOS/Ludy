// SPDX-License-Identifier: AGPL-3.0-only
// The reduced-rate worksheet (#6647), Section II of Mẫu số 01, Phụ lục III to Decree 174/2025/NĐ-CP, as pure functions: which sale invoices are listed, column (3) and column (6) per row (the
// value x 2%, to the dong, half up), the totals [07] and [08] as the sum of the rows, and the invoices outside the time the reduction applies, which are counted and not listed.
import { describe, expect, it } from 'vitest';
import { REDUCED_RATE_PERCENT, STANDARD_RATE_PERCENT, reducedRateWorksheet, reducedVat } from '../src/domain/reduced-rate-appendix.ts';

const doc = (number: string, rates: Array<{ rate: '8' | '10' | 'other'; taxable: string; vat: string }>, warnings: Array<'reduced_rate_outside_period' | 'rate_split'> = []) => ({
  issueDate: '2026-09-15',
  series: 'C26TAB',
  number,
  partyName: 'Công ty TNHH ABC',
  rates,
  warnings,
});

describe('reducedVat: column (6) = (3) x [(4) - (5)]', () => {
  it('is 2 points of the value: 10% less the 8% it is reduced to', () => {
    expect(STANDARD_RATE_PERCENT).toBe(10);
    expect(REDUCED_RATE_PERCENT).toBe(8);
    expect(reducedVat('1000000')).toBe('20000');
    expect(reducedVat('2500000')).toBe('50000');
    expect(reducedVat('0')).toBe('0');
  });

  it('rounds to the dong, half up, and away from zero for a negative value', () => {
    expect(reducedVat('333333')).toBe('6667');
    expect(reducedVat('25')).toBe('1');
    expect(reducedVat('24')).toBe('0');
    expect(reducedVat('74')).toBe('1');
    expect(reducedVat('-25')).toBe('-1');
    expect(reducedVat('-24')).toBe('0');
  });

  it('stays exact beyond the 15 digits a JS number holds', () => {
    expect(reducedVat('1234567890123456')).toBe('24691357802469');
  });
});

describe('reducedRateWorksheet', () => {
  it('lists one row per sale invoice with an 8% line, with the value of that line, and numbers them in order', () => {
    const w = reducedRateWorksheet([
      doc('1', [{ rate: '10', taxable: '1800000', vat: '180000' }]),
      doc('2', [
        { rate: '8', taxable: '333333', vat: '26667' },
        { rate: '10', taxable: '1000001', vat: '100001' },
      ]),
      doc('3', [{ rate: '8', taxable: '2500000', vat: '200000' }]),
    ]);
    expect(w).not.toBeNull();
    expect(w?.rows.map((r) => [r.no, r.number, r.taxable, r.reduced])).toEqual([
      [1, '2', '333333', '6667'],
      [2, '3', '2500000', '50000'],
    ]);
    expect(w?.rows[0]).toMatchObject({ series: 'C26TAB', issueDate: '2026-09-15', partyName: 'Công ty TNHH ABC' });
  });

  it('totals [07] as the sum of column (3) and [08] as the sum of the rounded rows of column (6)', () => {
    const w = reducedRateWorksheet([doc('1', [{ rate: '8', taxable: '333333', vat: '26667' }]), doc('2', [{ rate: '8', taxable: '333333', vat: '26667' }]), doc('3', [{ rate: '8', taxable: '2500000', vat: '200000' }])]);
    expect(w?.taxable).toBe('3166666');
    // 6667 + 6667 + 50000: each row is rounded, and the total is their sum (not the rounding of the total value x 2%, which is 63333).
    expect(w?.reduced).toBe('63334');
    expect(w?.outsidePeriod).toBe(0);
  });

  it('leaves out and counts an invoice whose 8% line is dated outside the time the reduction applies', () => {
    const w = reducedRateWorksheet([
      doc('1', [{ rate: '8', taxable: '1000000', vat: '80000' }]),
      doc('2', [{ rate: '8', taxable: '5000000', vat: '400000' }], ['reduced_rate_outside_period']),
    ]);
    expect(w?.rows.map((r) => r.number)).toEqual(['1']);
    expect(w?.taxable).toBe('1000000');
    expect(w?.reduced).toBe('20000');
    expect(w?.outsidePeriod).toBe(1);
    // Only such invoices: there is nothing to list, but the sheet still says why.
    const none = reducedRateWorksheet([doc('2', [{ rate: '8', taxable: '5000000', vat: '400000' }], ['reduced_rate_outside_period'])]);
    expect(none).toEqual({ rows: [], taxable: '0', reduced: '0', outsidePeriod: 1 });
  });

  it('is null when no sale has an 8% line, so the export has no such sheet', () => {
    expect(reducedRateWorksheet([])).toBeNull();
    expect(reducedRateWorksheet([doc('1', [{ rate: '10', taxable: '1800000', vat: '180000' }]), doc('2', [{ rate: 'other', taxable: '100', vat: '0' }])])).toBeNull();
  });
});
