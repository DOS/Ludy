// SPDX-License-Identifier: AGPL-3.0-only
// The difference between an original (XML) and the posted document (#2376): which currency, total and line differs and by how much,
// computed in decimal strings; the lines compared only when both sides have the same line numbers, as the books keep them (a
// discount is negative, a note or a line of nothing is not kept).
import { describe, expect, it } from 'vitest';
import { originalDifference, type OriginalFigures, type PostedDocumentFigures } from '../src/domain/original-difference.ts';

const POSTED: PostedDocumentFigures = { currency: 'VND', subtotal: '1000000', vat_amount: '100000', total: '1100000', foreign_subtotal: null, foreign_vat_amount: null, foreign_total: null };
const POSTED_LINES = [
  { lineNo: 1, amount: '600000' },
  { lineNo: 2, amount: '400000' },
];
const goods = (lineNo: number, amount: string) => ({ lineNo, nature: 'goods' as const, amount });
const SAME: OriginalFigures = { currency: 'VND', subtotal: '1000000', vatTotal: '100000', total: '1100000', lines: [goods(1, '600000'), goods(2, '400000')] };

describe('originalDifference', () => {
  it('finds nothing when the original reads the same figures, however they are written', () => {
    const same = originalDifference(POSTED, POSTED_LINES, { ...SAME, subtotal: '1000000.00', total: '1100000.0000', lines: [goods(2, '400000.0'), goods(1, '600000')] });
    expect(same).toEqual({ currency: null, currencyCode: 'VND', fields: [], linesComparison: 'same_count', lineCounts: null, lines: [] });
  });

  it('lists each total that differs with the original minus the posted amount, and the lines that differ', () => {
    const found = originalDifference(POSTED, POSTED_LINES, { ...SAME, subtotal: '1200000', vatTotal: '90000', total: '1290000', lines: [goods(1, '600000'), goods(2, '600000')] });
    expect(found.fields).toEqual([
      { field: 'subtotal', posted: '1000000', read: '1200000', delta: '200000' },
      { field: 'vat', posted: '100000', read: '90000', delta: '-10000' },
      { field: 'total', posted: '1100000', read: '1290000', delta: '190000' },
    ]);
    expect(found.lines).toEqual([{ lineNo: 2, posted: '400000', read: '600000', delta: '200000' }]);
    expect(found.linesComparison).toBe('same_count');
  });

  it('keeps decimals exact, with no float error', () => {
    const found = originalDifference({ ...POSTED, subtotal: '0.3', vat_amount: '0', total: '0.3' }, [{ lineNo: 1, amount: '0.3' }], { ...SAME, subtotal: '0.1', vatTotal: '0', total: '0.1', lines: [goods(1, '0.1')] });
    expect(found.fields.find((f) => f.field === 'subtotal')?.delta).toBe('-0.2');
    expect(found.lines[0]?.delta).toBe('-0.2');
  });

  it('reads a line as the books keep it: a discount is negative, a note and a line of nothing are not lines', () => {
    const posted = [
      { lineNo: 1, amount: '1000000' },
      { lineNo: 3, amount: '-200000' },
    ];
    const read = { ...SAME, lines: [goods(1, '1000000'), { lineNo: 3, nature: 'discount' as const, amount: '200000' }, { lineNo: 4, nature: 'note' as const, amount: '0' }, goods(5, '0')] };
    expect(originalDifference(POSTED, posted, read)).toMatchObject({ linesComparison: 'same_count', lines: [] });
    // A different discount is a difference of that line, in the signed amount.
    const other = { ...read, lines: [goods(1, '1000000'), { lineNo: 3, nature: 'discount' as const, amount: '100000' }] };
    expect(originalDifference(POSTED, posted, other).lines).toEqual([{ lineNo: 3, posted: '-200000', read: '-100000', delta: '100000' }]);
  });

  it('says the line numbers do not line up when a line is added, left out or renumbered, and compares none', () => {
    const added = originalDifference(POSTED, POSTED_LINES, { ...SAME, lines: [...SAME.lines, goods(3, '1')] });
    expect(added).toMatchObject({ linesComparison: 'count', lineCounts: { posted: 2, read: 3 }, lines: [] });
    const renumbered = originalDifference(POSTED, POSTED_LINES, { ...SAME, lines: [goods(1, '600000'), goods(5, '400000')] });
    expect(renumbered).toMatchObject({ linesComparison: 'count', lineCounts: { posted: 2, read: 2 }, lines: [] });
    // A repeated line number is not a match either.
    const repeated = originalDifference(POSTED, POSTED_LINES, { ...SAME, lines: [goods(1, '600000'), goods(1, '400000')] });
    expect(repeated.linesComparison).toBe('count');
  });

  it('names a different currency and lists no amount, since the amounts are not comparable', () => {
    const found = originalDifference(POSTED, POSTED_LINES, { ...SAME, currency: 'usd', subtotal: '10', vatTotal: '1', total: '11' });
    expect(found.currency).toEqual({ posted: 'VND', read: 'USD' });
    expect(found.currencyCode).toBe('VND');
    expect(found.fields).toEqual([]);
    expect(found.linesComparison).toBe('not_compared');
  });

  it('compares a foreign-currency invoice in its own currency and leaves its lines uncompared', () => {
    const usd: PostedDocumentFigures = { currency: 'USD', subtotal: '250000', vat_amount: '25000', total: '275000', foreign_subtotal: '10.00', foreign_vat_amount: '1.00', foreign_total: '11.00' };
    const same = originalDifference(usd, POSTED_LINES, { currency: 'USD', subtotal: '10', vatTotal: '1.0', total: '11', lines: [] });
    expect(same).toEqual({ currency: null, currencyCode: 'USD', fields: [], linesComparison: 'not_compared', lineCounts: null, lines: [] });
    const higher = originalDifference(usd, POSTED_LINES, { currency: 'USD', subtotal: '12.50', vatTotal: '1', total: '13.50', lines: [] });
    expect(higher.fields.map((f) => [f.field, f.delta])).toEqual([
      ['subtotal', '2.5'],
      ['total', '2.5'],
    ]);
  });

  it('lists a field whose posted amount the document kept none of, without a difference to compute', () => {
    const usd: PostedDocumentFigures = { currency: 'USD', subtotal: '250000', vat_amount: '25000', total: '275000', foreign_subtotal: null, foreign_vat_amount: null, foreign_total: null };
    const found = originalDifference(usd, [], { currency: 'USD', subtotal: '10', vatTotal: '1', total: '11', lines: [] });
    expect(found.fields).toEqual([
      { field: 'subtotal', posted: null, read: '10', delta: null },
      { field: 'vat', posted: null, read: '1', delta: null },
      { field: 'total', posted: null, read: '11', delta: null },
    ]);
  });
});
