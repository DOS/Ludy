// SPDX-License-Identifier: AGPL-3.0-only
// The months a settlement is posted in (#2516 rework, slice C1): the sale of a line belongs to the month of its order's delivery, a refund to the month of the settlement's last day, a line refunded at
// least as much as it sold needs no delivery day, a line with no usable day makes the settlement wait, and the two questions asked of the vouchers that exist (what still waits, whether it is posted).
import { describe, expect, it } from 'vitest';
import { DomainError } from '@ludy/kernel-runtime';
import { booksFromRows, type BooksRow } from '../src/books.ts';
import { assertSettlementMonthsSameBooks, monthEntryDate, settlementMonthsOf, settlementPosted, type SettlementMonthLine } from '../src/marketplace-settlement-months.ts';

const line = (sales: string, deliveredOn: string | null, over: Partial<SettlementMonthLine> = {}): SettlementMonthLine => ({ sales, sellerDiscount: '0', refund: '0', taxWithheld: '0', deliveredOn, ...over });

describe('the months of a settlement', () => {
  it('puts the sale in the month of delivery and dates the entry on the last day of that month, or the settlement\'s last day for its own month', () => {
    const r = settlementMonthsOf([line('100000', '2026-09-28'), line('50000', '2026-10-02'), line('20000', '2026-10-12', { sellerDiscount: '5000' })], '2026-10-15');
    expect(r.waiting).toBe(0);
    expect(r.months.map((m) => [m.month, m.date, m.net])).toEqual([
      ['2026-09', '2026-09-30', '100000'],
      ['2026-10', '2026-10-15', '65000'],
    ]);
  });

  it('puts a refund in the settlement\'s own month and a negative month runs the other way', () => {
    const r = settlementMonthsOf([line('100000', '2026-09-20', { refund: '30000' }), line('10000', '2026-10-03')], '2026-10-15');
    expect(r.months.map((m) => [m.month, m.net])).toEqual([
      ['2026-09', '100000'],
      ['2026-10', '-20000'],
    ]);
  });

  it('needs no delivery day for a line refunded at least as much as it sold, and counts the lines that wait', () => {
    const refunded = settlementMonthsOf([line('100000', null, { refund: '100000' }), line('40000', null, { refund: '50000' })], '2026-10-15');
    expect(refunded.waiting).toBe(0);
    expect(refunded.months.map((m) => [m.month, m.net])).toEqual([['2026-10', '-10000']]);
    const waits = settlementMonthsOf([line('100000', null), line('50000', '2026-10-02'), line('7000', '2026-11-02')], '2026-10-15');
    // A day after the settlement's last day is no usable day either.
    expect(waits.waiting).toBe(2);
  });

  it('keeps a month whose net is zero while it holds pieces: whether it has an entry is known only with the VAT rates (#4303 S3b)', () => {
    expect(settlementMonthsOf([line('0', '2026-10-02')], '2026-10-15').months.map((m) => [m.month, m.net])).toEqual([['2026-10', '0']]);
    expect(settlementMonthsOf([line('10000', '2026-10-02', { refund: '10000' })], '2026-10-15').months.map((m) => [m.month, m.net])).toEqual([['2026-10', '0']]);
    expect(settlementMonthsOf([], '2026-10-15').months).toEqual([]);
  });

  it('gives each piece the day whose VAT rate applies: the delivery day of a sale and of a refund of that sale, the entry date when the line has no usable day (#4303 S3b, rule 8)', () => {
    const rate = (r: ReturnType<typeof settlementMonthsOf>) => r.months.flatMap((m) => m.lines.map((l) => [m.month, l.sales, l.refund, l.rateDate]));
    // A sale and the refund of it, which falls in the settlement's own month: both take the sale's delivery day.
    expect(rate(settlementMonthsOf([line('100000', '2026-09-20', { refund: '30000' })], '2026-10-15'))).toEqual([['2026-09', '100000', '0', '2026-09-20'], ['2026-10', '0', '30000', '2026-09-20']]);
    // A line refunded at least as much as it sold with a known delivery day (before the last day): the refund takes that day's rate, exactly where the rate changes.
    expect(rate(settlementMonthsOf([line('100000', '2026-12-28', { refund: '100000' })], '2027-01-10'))).toEqual([['2027-01', '100000', '100000', '2026-12-28']]);
    // No delivery day, or one after the settlement's last day: the entry's date decides (null).
    expect(rate(settlementMonthsOf([line('100000', null, { refund: '100000' })], '2027-01-10'))).toEqual([['2027-01', '100000', '100000', null]]);
    expect(rate(settlementMonthsOf([line('100000', '2027-01-20', { refund: '100000' })], '2027-01-10'))).toEqual([['2027-01', '100000', '100000', null]]);
  });

  it('dates the last day of a short month', () => {
    expect(monthEntryDate('2026-02', '2026-03-10')).toBe('2026-02-28');
    expect(monthEntryDate('2028-02', '2028-03-10')).toBe('2028-02-29');
  });
});

describe('whether the posting stands', () => {
  it('stands when the settlement has vouchers and none is reversed: all its months are posted together or none', () => {
    expect(settlementPosted([])).toBe(false);
    expect(settlementPosted([{ month: '2026-09', reversed: false }, { month: '2026-10', reversed: false }])).toBe(true);
    // One month reversed, the others standing: not posted, the payout waits until the accountant puts the settlement right.
    expect(settlementPosted([{ month: '2026-09', reversed: false }, { month: '2026-10', reversed: true }])).toBe(false);
    expect(settlementPosted([{ month: null, reversed: false }])).toBe(true);
    expect(settlementPosted([{ month: null, reversed: true }])).toBe(false);
    // Re-posted after full reversal (#3106): old reversed vouchers alongside live replacements still count as posted, unless a month was reversed again without replacement.
    expect(settlementPosted([{ month: null, reversed: true }, { month: null, reversed: false }])).toBe(true);
    expect(settlementPosted([{ month: null, reversed: true }, { month: '2026-09', reversed: false }, { month: '2026-10', reversed: false }])).toBe(true);
    expect(settlementPosted([{ month: '2026-09', reversed: true }, { month: '2026-10', reversed: true }, { month: '2026-09', reversed: false }, { month: '2026-10', reversed: false }])).toBe(true);
    expect(settlementPosted([{ month: '2026-09', reversed: true }, { month: '2026-10', reversed: true }, { month: '2026-09', reversed: false }, { month: '2026-10', reversed: true }])).toBe(false);
    // Live whole-settlement voucher symmetry (#5454, #3106): an unreversed whole-settlement voucher stands posted even alongside reversed monthly vouchers, while reversed whole + half-reversed monthly stays false.
    expect(settlementPosted([{ month: '2026-09', reversed: true }, { month: '2026-10', reversed: true }, { month: null, reversed: false }])).toBe(true);
    expect(settlementPosted([{ month: '2026-09', reversed: true }, { month: null, reversed: false }])).toBe(true);
    expect(settlementPosted([{ month: null, reversed: true }, { month: '2026-09', reversed: true }, { month: null, reversed: false }])).toBe(true);
    expect(settlementPosted([{ month: null, reversed: true }, { month: '2026-09', reversed: true }])).toBe(false);
    expect(settlementPosted([{ month: null, reversed: true }, { month: '2026-09', reversed: true }, { month: '2026-10', reversed: false }])).toBe(false);
  });

  it('keeps a month whose net is zero whether or not tax was withheld on its lines: the entry built with the rates says what it posts', () => {
    const lines = [line('40000', '2026-11-03', { taxWithheld: '600' }), line('100000', '2026-10-05', { refund: '40000' })];
    expect(settlementMonthsOf(lines, '2026-11-15').months.map((m) => [m.month, m.net])).toEqual([['2026-10', '100000'], ['2026-11', '0']]);
    const none = settlementMonthsOf([line('40000', '2026-11-03'), line('100000', '2026-10-05', { refund: '40000' })], '2026-11-15');
    expect(none.months.map((m) => m.month)).toEqual(['2026-10', '2026-11']);
  });
});

describe('refusal when a settlement spans a books switch (#5337)', () => {
  const switched: BooksRow[] = [{ regime: 'tt99', version: '2026.1', effectiveFrom: '2027-01-01' }];
  const booksAt = (rows: readonly BooksRow[]) => (date: string) => booksFromRows(rows, date);

  it('passes single-regime settlements on either side of the switch, including when a future switch is scheduled', () => {
    const before = settlementMonthsOf([line('100000', '2026-11-28'), line('200000', '2026-12-20')], '2026-12-31');
    expect(() => assertSettlementMonthsSameBooks(before.months, '2026-12-31', booksAt(switched))).not.toThrow();

    const after = settlementMonthsOf([line('100000', '2027-01-05'), line('200000', '2027-02-03')], '2027-02-15');
    expect(() => assertSettlementMonthsSameBooks(after.months, '2027-02-15', booksAt(switched))).not.toThrow();

    // A line delivered before the switch and refunded at least as much as sold belongs only to the settlement month (after the switch).
    const fullRefund = settlementMonthsOf([line('100000', '2026-12-28', { refund: '120000' })], '2027-01-10');
    expect(() => assertSettlementMonthsSameBooks(fullRefund.months, '2027-01-10', booksAt(switched))).not.toThrow();
  });

  it('refuses a settlement whose delivery months span the TT133 to TT99 switch and names the mismatched months', () => {
    const cross = settlementMonthsOf([line('100000', '2026-11-28'), line('200000', '2026-12-28'), line('300000', '2027-01-05')], '2027-01-15');
    let caught: unknown;
    try {
      assertSettlementMonthsSameBooks(cross.months, '2027-01-15', booksAt(switched));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(DomainError);
    expect(caught).toMatchObject({
      code: 'MARKETPLACE_SETTLEMENT_SPANS_BOOKS_SWITCH',
      status: 422,
      details: { periodTo: '2027-01-15', periodRegime: 'tt99', periodChartVersion: '2026.1', months: ['2026-11', '2026-12'], otherRegimes: ['tt133'] },
    });
    const msg = (caught as DomainError).message;
    expect(msg).toContain('2026-11, 2026-12 thuộc Thông tư 133');
    expect(msg).toContain('Thông tư 99');
    expect(msg).not.toContain('phiên bản hệ thống tài khoản');
  });

  it('refuses when the period ends under TT99 while every delivery month was under TT133', () => {
    const decOnly = settlementMonthsOf([line('100000', '2026-12-28')], '2027-01-10');
    expect(() => assertSettlementMonthsSameBooks(decOnly.months, '2027-01-10', booksAt(switched))).toThrowError(DomainError);
    try {
      assertSettlementMonthsSameBooks(decOnly.months, '2027-01-10', booksAt(switched));
    } catch (e) {
      expect(e).toMatchObject({ code: 'MARKETPLACE_SETTLEMENT_SPANS_BOOKS_SWITCH', status: 422, details: { months: ['2026-12'] } });
      expect((e as DomainError).message).toContain('2026-12');
    }
  });

  it('refuses when delivery months span a chart version switch within the same regime', () => {
    const rows: BooksRow[] = [
      { regime: 'tt99', version: '2026.1', effectiveFrom: '2026-01-01' },
      { regime: 'tt99', version: '2026.9', effectiveFrom: '2027-01-01' },
    ];
    const cross = settlementMonthsOf([line('100000', '2026-12-28'), line('200000', '2027-01-05')], '2027-01-15');
    try {
      assertSettlementMonthsSameBooks(cross.months, '2027-01-15', booksAt(rows));
      expect.unreachable('should have refused chart version switch');
    } catch (e) {
      expect(e).toMatchObject({
        code: 'MARKETPLACE_SETTLEMENT_SPANS_BOOKS_SWITCH',
        status: 422,
        details: { periodRegime: 'tt99', periodChartVersion: '2026.9', months: ['2026-12'], otherRegimes: [] },
      });
      const msg = (e as DomainError).message;
      expect(msg).toContain('phiên bản hệ thống tài khoản khác với cuối kỳ (Thông tư 99): 2026-12');
      expect(msg).not.toContain('chế độ kế toán khác');
    }
  });

  it('separates regime-mismatched and chart-version-mismatched months when a settlement spans three charts (#5443)', () => {
    const rows: BooksRow[] = [
      { regime: 'tt133', version: '2026.1', effectiveFrom: '2026-01-01' },
      { regime: 'tt99', version: '2026.1', effectiveFrom: '2027-01-01' },
      { regime: 'tt99', version: '2026.9', effectiveFrom: '2027-02-01' },
    ];
    const cross = settlementMonthsOf(
      [line('100000', '2026-11-20'), line('150000', '2026-12-28'), line('200000', '2027-01-10'), line('300000', '2027-02-05')],
      '2027-02-15',
    );
    try {
      assertSettlementMonthsSameBooks(cross.months, '2027-02-15', booksAt(rows));
      expect.unreachable('should have refused 3-chart span');
    } catch (e) {
      expect(e).toBeInstanceOf(DomainError);
      expect(e).toMatchObject({
        code: 'MARKETPLACE_SETTLEMENT_SPANS_BOOKS_SWITCH',
        status: 422,
        details: {
          periodTo: '2027-02-15',
          periodRegime: 'tt99',
          periodChartVersion: '2026.9',
          months: ['2026-11', '2026-12', '2027-01'],
          otherRegimes: ['tt133'],
        },
      });
      const msg = (e as DomainError).message;
      expect(msg).toContain('2026-11, 2026-12 thuộc Thông tư 133');
      expect(msg).toContain('phiên bản hệ thống tài khoản khác: 2027-01');
      expect(msg).toContain('Thông tư 99');
      expect(msg).not.toContain('2027-01 thuộc Thông tư 133');
      expect(msg).not.toContain('2026-12, 2027-01 thuộc');
    }
  });
});
