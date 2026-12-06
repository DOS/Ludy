// SPDX-License-Identifier: AGPL-3.0-only
// The year-end revaluation worksheet's pure helpers (#6896): the date it opens on and the request built from what the user typed.
import { describe, expect, it } from 'vitest';
import { FX_CURRENCIES, defaultFxDate, emptyFxRow, fxBook, fxForeign, fxItemsOf, fxRate, fxRatesOf } from '../src/lib/fx-revaluation.ts';

describe('the date the worksheet opens on', () => {
  it('is the last day of the year the year-end checklist is normally for', () => {
    // In the last three months of the year the year about to close, otherwise the year before.
    expect(defaultFxDate(new Date('2026-12-06T05:00:00Z'))).toBe('2026-12-31');
    expect(defaultFxDate(new Date('2026-10-01T05:00:00Z'))).toBe('2026-12-31');
    expect(defaultFxDate(new Date('2027-03-15T05:00:00Z'))).toBe('2026-12-31');
    expect(defaultFxDate(new Date('2026-06-30T05:00:00Z'))).toBe('2025-12-31');
  });
});

describe('typed amounts', () => {
  it('takes a rate as a positive decimal with a dot and at most 10 decimals, never a guess', () => {
    expect(fxRate('25 432.5')).toBe('25432.5');
    expect(fxRate('25000')).toBe('25000');
    expect(fxRate('0')).toBeNull();
    expect(fxRate('0.0000000001')).toBe('0.0000000001');
    expect(fxRate('0.00000000001')).toBeNull();
    expect(fxRate('25,432')).toBeNull();
    expect(fxRate('-5')).toBeNull();
    expect(fxRate('')).toBeNull();
  });

  it('takes a foreign balance with up to 4 decimals and a book value in whole dong with grouping dropped', () => {
    expect(fxForeign('1500.75')).toBe('1500.75');
    expect(fxForeign('1500.12345')).toBeNull();
    expect(fxForeign('-1')).toBeNull();
    expect(fxBook('48.000.000')).toBe('48000000');
    expect(fxBook('48 000 000')).toBe('48000000');
    expect(fxBook('-1,000')).toBe('-1000');
    expect(fxBook('')).toBeNull();
    expect(fxBook('1.5x')).toBeNull();
  });

  it('knows the foreign currencies of the books and never VND', () => {
    expect(FX_CURRENCIES).toContain('USD');
    expect(FX_CURRENCIES).not.toContain('VND');
  });
});

describe('the typed rows keep a stable key', () => {
  it('gives every new row its own id, so a removed row never shifts the others', () => {
    const ids = [emptyFxRow(), emptyFxRow(), emptyFxRow()].map((r) => r.id);
    expect(new Set(ids).size).toBe(3);
  });
});

describe('the request built from the typed rows and rates', () => {
  it('ignores an empty row, keeps a complete one and lists the indexes of a wrong one', () => {
    const rows = [
      { ...emptyFxRow() },
      { id: 'b', account: '1122', currency: 'USD', label: ' Vietcombank USD ', foreign: '2000', book: '48.000.000' },
      { id: 'c', account: '34', currency: 'USD', label: '', foreign: '1', book: '' },
      { id: 'd', account: '341', currency: 'EUR', label: '', foreign: 'abc', book: '' },
      { id: 'e', account: '341', currency: 'EUR', label: '', foreign: '300', book: '' },
    ];
    const { items, invalid } = fxItemsOf(rows);
    expect(invalid).toEqual([2, 3]);
    expect(items).toEqual([
      { account: '1122', currency: 'USD', foreignBalance: '2000', bookVnd: '48000000', label: 'Vietcombank USD' },
      { account: '341', currency: 'EUR', foreignBalance: '300' },
    ]);
  });

  it('keeps the rates that are rates, leaves the empty ones and names the ones typed wrong', () => {
    expect(fxRatesOf({ USD: '25000', EUR: '', JPY: '0,17' })).toEqual({ rates: [{ currency: 'USD', rate: '25000' }], invalid: ['JPY'] });
  });
});
