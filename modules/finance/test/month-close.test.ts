// SPDX-License-Identifier: AGPL-3.0-only
// The month-close checklist's rules (finance.month_close) as pure functions: the bounds of a month, which VAT period a month belongs to for a monthly and a quarterly filer, when a
// lock covers a month, which items apply, and the checklist built from the counts. The reads themselves are checked in apps/kernel/test/finance-month-close.db.test.ts.
import { describe, expect, it } from 'vitest';
import { MONTH_CLOSE_ITEMS } from '@ludy/kernel-contract';
import { buildMonthClose, depreciationOpen, lockCovers, monthBounds, monthOver, openKeys, portalPeriods, vatMarkPeriod, type MonthCloseCounts } from '../src/domain/month-close.ts';

const ENTITY = 'le-1';
const COUNTS: MonthCloseCounts = { proposals: 3, invoices: { count: 2, period: '2026-10' }, bank: 17, marketplace: 0, stock: true, vat: { period: '2026-10', open: true }, depreciation: true, lock: true };

describe('monthBounds', () => {
  it('gives the first day, the first day of the next month and the last day, across year ends and leap years', () => {
    expect(monthBounds('2026-10')).toEqual({ month: '2026-10', from: '2026-10-01', next: '2026-11-01', last: '2026-10-31' });
    expect(monthBounds('2026-12')).toEqual({ month: '2026-12', from: '2026-12-01', next: '2027-01-01', last: '2026-12-31' });
    expect(monthBounds('2028-02').last).toBe('2028-02-29');
    expect(monthBounds('2027-02').last).toBe('2027-02-28');
    expect(monthBounds('2026-04').last).toBe('2026-04-30');
  });

  it('refuses what is not a month', () => {
    for (const bad of ['2026-13', '2026-00', '2026', 'abc', '2026-1']) expect(() => monthBounds(bad), bad).toThrow();
  });
});

describe('monthOver', () => {
  it('is true from the first day of the next month on', () => {
    const b = monthBounds('2026-10');
    expect(monthOver(b, '2026-10-31')).toBe(false);
    expect(monthOver(b, '2026-11-01')).toBe(true);
    expect(monthOver(b, '2027-03-01')).toBe(true);
  });
});

describe('the VAT period of a month', () => {
  it('is the month itself for a monthly filer, and for an org that never set a period', () => {
    expect(vatMarkPeriod('2026-10', 'month')).toBe('2026-10');
    expect(vatMarkPeriod('2026-10', null)).toBe('2026-10');
    expect(portalPeriods('2026-10', 'month')).toEqual(['2026-10']);
    expect(portalPeriods('2026-12', null)).toEqual(['2026-12']);
  });

  it('is the quarter for a quarterly filer in the last month of it only, and nothing in the other two', () => {
    expect(vatMarkPeriod('2026-10', 'quarter')).toBeNull();
    expect(vatMarkPeriod('2026-11', 'quarter')).toBeNull();
    expect(vatMarkPeriod('2026-12', 'quarter')).toBe('2026-Q4');
    expect(vatMarkPeriod('2026-03', 'quarter')).toBe('2026-Q1');
    expect(vatMarkPeriod('2026-09', 'quarter')).toBe('2026-Q3');
  });

  it('reads the portal lists of the month, and for a quarterly filer in the last month of its quarter the quarter\'s first, so one invoice is never counted twice', () => {
    expect(portalPeriods('2026-10', 'quarter')).toEqual(['2026-10']);
    expect(portalPeriods('2026-12', 'quarter')).toEqual(['2026-Q4', '2026-12']);
  });
});

describe('lockCovers', () => {
  const b = monthBounds('2026-10');
  it('covers the month only when it runs through the last day', () => {
    expect(lockCovers(null, b)).toBe(false);
    expect(lockCovers('2026-09-30', b)).toBe(false);
    expect(lockCovers('2026-10-30', b)).toBe(false);
    expect(lockCovers('2026-10-31', b)).toBe(true);
    expect(lockCovers('2026-11-30', b)).toBe(true);
  });
});

describe('buildMonthClose', () => {
  const b = monthBounds('2026-10');

  it('lists every applicable item in the fixed order, with its count and period', () => {
    const view = buildMonthClose(ENTITY, b, COUNTS);
    expect(view.month).toBe('2026-10');
    expect(view.legalEntityId).toBe(ENTITY);
    // Every item but the optional ones (cash, advances, opening_depreciation), which appear only when they apply (#6769, #6925, #6792).
    expect(view.items.map((i) => i.key)).toEqual(MONTH_CLOSE_ITEMS.filter((key) => key !== 'cash' && key !== 'advances' && key !== 'opening_depreciation'));
    expect(view.items).toEqual([
      { key: 'proposals', count: 3, period: null },
      { key: 'invoices', count: 2, period: '2026-10' },
      { key: 'bank', count: 17, period: null },
      { key: 'marketplace', count: 0, period: null },
      { key: 'stock', count: 1, period: null },
      { key: 'vat', count: 1, period: '2026-10' },
      { key: 'depreciation', count: 1, period: null },
      { key: 'lock', count: 1, period: null },
    ]);
  });

  it('adds the cash row, after the bank one, only when cash on hand was below zero on some day (#6769)', () => {
    const withCash = buildMonthClose(ENTITY, b, { ...COUNTS, cash: 3 });
    expect(withCash.items.map((i) => i.key)).toEqual(['proposals', 'invoices', 'bank', 'cash', 'marketplace', 'stock', 'vat', 'depreciation', 'lock']);
    expect(withCash.items.find((i) => i.key === 'cash')).toEqual({ key: 'cash', count: 3, period: null });
    expect(openKeys(withCash)).toContain('cash');
    for (const none of [{ ...COUNTS, cash: 0 }, { ...COUNTS }]) expect(buildMonthClose(ENTITY, b, none).items.some((i) => i.key === 'cash')).toBe(false);
  });

  it('adds the advances row, after cash and before marketplace, only when at least one person has an open staff advance (#6925)', () => {
    const withAdvances = buildMonthClose(ENTITY, b, { ...COUNTS, cash: 1, advances: 2 });
    expect(withAdvances.items.map((i) => i.key)).toEqual(['proposals', 'invoices', 'bank', 'cash', 'advances', 'marketplace', 'stock', 'vat', 'depreciation', 'lock']);
    expect(withAdvances.items.find((i) => i.key === 'advances')).toEqual({ key: 'advances', count: 2, period: null });
    expect(openKeys(withAdvances)).toContain('advances');
    for (const none of [{ ...COUNTS, advances: 0 }, { ...COUNTS }]) expect(buildMonthClose(ENTITY, b, none).items.some((i) => i.key === 'advances')).toBe(false);
  });

  it('adds the opening-depreciation row, before the lock, only when the register holds a brought-forward asset (#6792)', () => {
    const open = buildMonthClose(ENTITY, b, { ...COUNTS, openingDepreciation: 2 });
    expect(open.items.map((i) => i.key)).toEqual(['proposals', 'invoices', 'bank', 'marketplace', 'stock', 'vat', 'depreciation', 'opening_depreciation', 'lock']);
    expect(open.items.find((i) => i.key === 'opening_depreciation')).toEqual({ key: 'opening_depreciation', count: 2, period: null });
    expect(openKeys(open)).toContain('opening_depreciation');
    // Matching: the row is there and done.
    const done = buildMonthClose(ENTITY, b, { ...COUNTS, openingDepreciation: 0 });
    expect(done.items.find((i) => i.key === 'opening_depreciation')).toEqual({ key: 'opening_depreciation', count: 0, period: null });
    expect(openKeys(done)).not.toContain('opening_depreciation');
    for (const none of [{ ...COUNTS, openingDepreciation: null }, { ...COUNTS }]) expect(buildMonthClose(ENTITY, b, none).items.some((i) => i.key === 'opening_depreciation')).toBe(false);
  });

  it('leaves out the items that do not apply, and counts the done yes or no items as 0', () => {
    const view = buildMonthClose(ENTITY, b, { ...COUNTS, invoices: null, stock: null, vat: { period: '2026-Q4', open: false }, depreciation: null, lock: false });
    expect(view.items.map((i) => i.key)).toEqual(['proposals', 'bank', 'marketplace', 'vat', 'lock']);
    expect(view.items.find((i) => i.key === 'vat')).toEqual({ key: 'vat', count: 0, period: '2026-Q4' });
    expect(view.items.find((i) => i.key === 'lock')?.count).toBe(0);
    expect(buildMonthClose(ENTITY, b, { ...COUNTS, vat: null }).items.some((i) => i.key === 'vat')).toBe(false);
  });

  it('carries the sales direction on the invoices item only when it is set, so the link can open the sales tab', () => {
    const sale = buildMonthClose(ENTITY, b, { ...COUNTS, invoices: { count: 3, period: '2026-10', direction: 'sale' } });
    expect(sale.items.find((i) => i.key === 'invoices')).toEqual({ key: 'invoices', count: 3, period: '2026-10', direction: 'sale' });
    expect(buildMonthClose(ENTITY, b, COUNTS).items.find((i) => i.key === 'invoices')).not.toHaveProperty('direction');
  });

  it('names the open items, in the fixed order, for the coworker', () => {
    expect(openKeys(buildMonthClose(ENTITY, b, COUNTS))).toEqual(['proposals', 'invoices', 'bank', 'stock', 'vat', 'depreciation', 'lock']);
    expect(openKeys(buildMonthClose(ENTITY, b, { proposals: 0, invoices: null, bank: 0, marketplace: 0, stock: false, vat: { period: '2026-10', open: false }, depreciation: false, lock: false }))).toEqual([]);
  });
});

describe('the depreciation item (#6643)', () => {
  const b = monthBounds('2026-10');
  const asset = (id: string, over: Partial<{ cost: string; startMonth: string; months: number; endedMonth: string | null }> = {}) => ({ id, cost: '12000000', startMonth: '2026-01-01', months: 12, endedMonth: null, ...over });

  it('is a yes or no item placed before the period lock, open as 1 and done as 0, and left out when it does not apply', () => {
    expect(buildMonthClose(ENTITY, b, COUNTS).items.map((i) => i.key).slice(-2)).toEqual(['depreciation', 'lock']);
    expect(buildMonthClose(ENTITY, b, { ...COUNTS, depreciation: false }).items.find((i) => i.key === 'depreciation')).toEqual({ key: 'depreciation', count: 0, period: null });
    expect(buildMonthClose(ENTITY, b, { ...COUNTS, depreciation: null }).items.some((i) => i.key === 'depreciation')).toBe(false);
  });

  it('is open while an asset has an amount for the month and no depreciation line', () => {
    expect(depreciationOpen([asset('a')], new Set(), '2026-10-01')).toBe(true);
    expect(depreciationOpen([asset('a')], new Set(['a|2026-10-01']), '2026-10-01')).toBe(false);
    // One asset posted, another not: still open. A line of another month does not count.
    expect(depreciationOpen([asset('a'), asset('b')], new Set(['a|2026-10-01']), '2026-10-01')).toBe(true);
    expect(depreciationOpen([asset('a')], new Set(['a|2026-09-01']), '2026-10-01')).toBe(true);
  });

  it('is not held open by an asset with no amount for the month: not started, past its schedule, or stopped before the month', () => {
    expect(depreciationOpen([asset('a', { startMonth: '2026-11-01' })], new Set(), '2026-10-01')).toBe(false);
    expect(depreciationOpen([asset('a', { startMonth: '2025-01-01', months: 12 })], new Set(), '2026-10-01')).toBe(false);
    expect(depreciationOpen([asset('a', { endedMonth: '2026-08-01' })], new Set(), '2026-10-01')).toBe(false);
    // The month it was stopped in still counts.
    expect(depreciationOpen([asset('a', { endedMonth: '2026-10-01' })], new Set(), '2026-10-01')).toBe(true);
    expect(depreciationOpen([], new Set(), '2026-10-01')).toBe(false);
  });
});
