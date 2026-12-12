// SPDX-License-Identifier: AGPL-3.0-only
// The one line-totals rule a quote and an e-invoice draft share (#2693, docs/plan/crm-quotes.md 4.4): half up to the whole dong, per line, with an optional
// discount, exempt and non-standard VAT rates, and totals that are the sums of the rounded lines.
import { describe, expect, it } from 'vitest';
import { computeLineTotals, money, normalizeVatRate, sumLineTotals, toMoney, tryComputeLineTotals } from '../src/index.ts';

export const LINE_CASES: { name: string; line: { quantity: string; unitPrice: string; discountPercent?: string; vatRate: string }; amount: string; vatAmount: string; vatRate: string }[] = [
  { name: 'a whole amount at 10%', line: { quantity: '2', unitPrice: '1500000', vatRate: '10%' }, amount: '3000000', vatAmount: '300000', vatRate: '10%' },
  { name: 'rounds .5 of the amount up', line: { quantity: '3', unitPrice: '333.5', vatRate: '10%' }, amount: '1001', vatAmount: '100', vatRate: '10%' },
  { name: 'rounds below .5 down', line: { quantity: '1', unitPrice: '100.49', vatRate: '10' }, amount: '100', vatAmount: '10', vatRate: '10%' },
  { name: 'rounds the VAT half up', line: { quantity: '1', unitPrice: '25', vatRate: '10%' }, amount: '25', vatAmount: '3', vatRate: '10%' },
  { name: 'applies a discount before the rounding', line: { quantity: '1', unitPrice: '1000000', discountPercent: '12.5', vatRate: '8%' }, amount: '875000', vatAmount: '70000', vatRate: '8%' },
  { name: 'a discount that lands on .5', line: { quantity: '1', unitPrice: '1001', discountPercent: '50', vatRate: '0%' }, amount: '501', vatAmount: '0', vatRate: '0%' },
  { name: 'a full discount is zero', line: { quantity: '4', unitPrice: '99', discountPercent: '100', vatRate: '10%' }, amount: '0', vatAmount: '0', vatRate: '10%' },
  { name: 'exempt (KCT) carries no VAT', line: { quantity: '1.5', unitPrice: '100001', vatRate: 'kct' }, amount: '150002', vatAmount: '0', vatRate: 'KCT' },
  { name: 'not declared (KKKNT) carries no VAT', line: { quantity: '1', unitPrice: '5000', vatRate: 'KKKNT' }, amount: '5000', vatAmount: '0', vatRate: 'KKKNT' },
  { name: 'five percent without the sign', line: { quantity: '7', unitPrice: '99.99', discountPercent: '0.5', vatRate: '5' }, amount: '696', vatAmount: '35', vatRate: '5%' },
  { name: 'six decimals of quantity', line: { quantity: '0.333333', unitPrice: '3000', vatRate: '10%' }, amount: '1000', vatAmount: '100', vatRate: '10%' },
  { name: 'a negative unit price for an adjusting e-invoice decrease', line: { quantity: '1', unitPrice: '-20000', vatRate: '10%' }, amount: '-20000', vatAmount: '-2000', vatRate: '10%' },
  { name: 'stays exact beyond JS safe integer precision via decimal.js', line: { quantity: '1', unitPrice: '9007199254740993', vatRate: '0%' }, amount: '9007199254740993', vatAmount: '0', vatRate: '0%' },
];

describe('computeLineTotals', () => {
  for (const c of LINE_CASES) {
    it(c.name, () => {
      expect(computeLineTotals(c.line)).toEqual({ amount: c.amount, vatAmount: c.vatAmount, vatRate: c.vatRate });
      expect(tryComputeLineTotals(c.line)).toEqual({ amount: c.amount, vatAmount: c.vatAmount, vatRate: c.vatRate });
    });
  }

  it.each(['', '   ', 'abc', '1.2.3', '.5', '5.', 'NaN', 'Infinity', '-Infinity', '1e5', '1,000', '1 000', '+1', '-1', '-0'])(
    'rejects malformed or negative quantity %j instead of silently zeroing',
    (quantity) => {
      expect(() => computeLineTotals({ quantity, unitPrice: '1000', vatRate: '10%' })).toThrow(RangeError);
      expect(tryComputeLineTotals({ quantity, unitPrice: '1000', vatRate: '10%' })).toBeNull();
    },
  );

  it.each(['', '   ', 'abc', '1.2.3', '.5', '5.', 'NaN', 'Infinity', '-Infinity', '1e5', '1,000', '1 000', '+1'])(
    'rejects malformed unitPrice %j instead of silently zeroing',
    (unitPrice) => {
      expect(() => computeLineTotals({ quantity: '1', unitPrice, vatRate: '10%' })).toThrow(RangeError);
      expect(tryComputeLineTotals({ quantity: '1', unitPrice, vatRate: '10%' })).toBeNull();
    },
  );

  it.each(['', '   ', 'abc', '1.2.3', 'NaN', 'Infinity', '-Infinity', '-0.1', '-5', '100.01', '150', '1e2'])(
    'rejects malformed or out-of-range discountPercent %j',
    (discountPercent) => {
      expect(() => computeLineTotals({ quantity: '1', unitPrice: '1000', discountPercent, vatRate: '10%' })).toThrow(RangeError);
      expect(tryComputeLineTotals({ quantity: '1', unitPrice: '1000', discountPercent, vatRate: '10%' })).toBeNull();
    },
  );
});

describe('normalizeVatRate', () => {
  it('writes the rates of the set as an invoice does and refuses the rest', () => {
    expect(['0', '5%', ' 8 ', '10%', 'kct', 'KKKNT', 'KHAC:3.5%'].map(normalizeVatRate)).toEqual(['0%', '5%', '8%', '10%', 'KCT', 'KKKNT', 'KHAC:3.5%']);
    expect(['7%', '11', '100%', '', 'abc', 'KHAC'].map(normalizeVatRate)).toEqual([null, null, null, null, null, null]);
  });
});

describe('sumLineTotals', () => {
  it('is the sum of the rounded lines, including amounts beyond JS safe integer precision', () => {
    const lines = LINE_CASES.map((c) => computeLineTotals(c.line));
    const totals = sumLineTotals(lines);
    const expectedSubtotal = toMoney(lines.reduce((a, c) => a.plus(money(c.amount)), money(0)));
    const expectedVat = toMoney(lines.reduce((a, c) => a.plus(money(c.vatAmount)), money(0)));
    const expectedTotal = toMoney(money(expectedSubtotal).plus(money(expectedVat)));
    expect(totals).toEqual({
      subtotal: '9007199258754318',
      vatAmount: '368248',
      total: '9007199259122566',
    });
    expect(totals).toEqual({ subtotal: expectedSubtotal, vatAmount: expectedVat, total: expectedTotal });
    expect(sumLineTotals([{ amount: '9007199254740993', vatAmount: '0' }, { amount: '2', vatAmount: '1' }])).toEqual({
      subtotal: '9007199254740995',
      vatAmount: '1',
      total: '9007199254740996',
    });
    expect(sumLineTotals([])).toEqual({ subtotal: '0', vatAmount: '0', total: '0' });
  });

  it('rejects empty or malformed line amounts instead of silently treating them as zero', () => {
    for (const bad of ['', '   ', 'abc', '1.2.3', 'NaN', 'Infinity']) {
      expect(() => sumLineTotals([{ amount: bad, vatAmount: '0' }]), bad).toThrow(RangeError);
      expect(() => sumLineTotals([{ amount: '100', vatAmount: bad }]), bad).toThrow(RangeError);
    }
  });
});
