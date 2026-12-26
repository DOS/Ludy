// SPDX-License-Identifier: AGPL-3.0-only
// What stays kept when a caller reads a builder line with no typed pieces and no kinds (#11771); the spoofed counts that must be dropped are in test/invariant/member-vy-figure-untyped-builder-core.test.ts.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../src/member-vy/brief-figure-pairing.ts';

const PAYABLE = 'Supplier payable for Bơ (9 unpaid bills): 36.500.000 VND; 3 unpaid bills; since 2026-10-02';
const PLAIN_PAYABLE = 'Supplier payable for Công ty Bột Sạch: 36.500.000 VND; 3 unpaid bills; since 2026-10-02';

describe('a builder line with no typed pieces and no kinds', () => {
  it('keeps a count against a line that is no line of the builder, as before', () => {
    expect(briefFiguresPaired('Có 2 hóa đơn.', ['Open deal for X: Báo giá (2 open invoices; stage: won)'])).toBe(true);
    expect(briefFiguresPaired('Hợp đồng có 1 trên 2 người đã ký.', ['Recent eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng (in progress; signed: 1 of 2)'])).toBe(true);
  });

  it('still drops a wrong count of a plain builder line', () => {
    expect(briefFiguresPaired('Còn 9 hóa đơn chưa trả.', [PLAIN_PAYABLE])).toBe(false);
  });

  it('keeps the verdict of dev when the caller gives the typed pieces or the kinds (the brief)', () => {
    expect(briefFiguresPaired('Còn 3 hóa đơn chưa trả.', [PAYABLE], [['Bơ (9 unpaid bills)']], ['supplier_payable'])).toBe(true);
    expect(briefFiguresPaired('Còn 9 hóa đơn chưa trả.', [PAYABLE], [['Bơ (9 unpaid bills)']], ['supplier_payable'])).toBe(false);
    expect(briefFiguresPaired('Còn 3 hóa đơn chưa trả.', [PAYABLE], undefined, ['supplier_payable'])).toBe(true);
  });

  it('stays linear on a long line and on many labels', () => {
    const started = performance.now();
    const long = `Supplier payable for ${'Bơ (9 unpaid bills) '.repeat(5_000)}: 36.500.000 VND; 3 unpaid bills; since 2026-10-02`;
    expect(briefFiguresPaired('Còn 9 hóa đơn chưa trả.', [long])).toBe(false);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  // The honest count of such a line is dropped too: with no typed pieces nothing tells the code's words from a name or a title (fail closed, LOW; the three callers cite no builder line today).
  it.todo('keeps the honest count 3 of a builder line read with no typed pieces and no kinds (a caller that cites builder lines must give the typed pieces)');
});
