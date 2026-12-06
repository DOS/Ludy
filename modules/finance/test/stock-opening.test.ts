// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for opening stock pure helpers (#6762): line valuation and non-blocking account reconciliation.
import { describe, expect, it } from 'vitest';
import { openingLineValue, reconcileOpeningStock } from '../src/domain/stock-opening.ts';

describe('opening stock domain (#6762)', () => {
  it('computes exact opening line value with decimal.js rounding to 4 decimals', () => {
    expect(openingLineValue('10', '125000')).toBe('1250000');
    expect(openingLineValue('2.5', '40000.5')).toBe('100001.25');
    expect(openingLineValue('0.333333', '100')).toBe('33.3333');
  });

  it('reconciles opening stock per account against opening balance entries (non-blocking)', () => {
    const stock = new Map([
      ['156', '100000000'],
      ['1561', '25000000'],
    ]);
    const balance = new Map([
      ['152', '10000000'],
      ['156', '100000000'],
      ['1561', '20000000'],
    ]);
    expect(reconcileOpeningStock(stock, balance)).toEqual([
      { accountCode: '152', stockValue: '0', openingBalance: '10000000', difference: '-10000000' },
      { accountCode: '156', stockValue: '100000000', openingBalance: '100000000', difference: '0' },
      { accountCode: '1561', stockValue: '25000000', openingBalance: '20000000', difference: '5000000' },
    ]);
  });

  it('returns empty array when neither opening stock nor opening balance has stock accounts', () => {
    expect(reconcileOpeningStock(new Map(), new Map())).toEqual([]);
  });
});
