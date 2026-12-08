// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for deterministic FEFO lot allocation and date helpers (#7042, Refs #2525, #2499; Build 14d).
import { describe, expect, it } from 'vitest';
import { addDaysIsoDate, daysBetweenIsoDates, planFefo } from '../src/stock-lot-fefo.ts';

describe('stock-lot-fefo (#7042)', () => {
  it('allocates earliest-expiring non-expired lots first, nulls last, then createdAt and lotId', () => {
    const plan = planFefo({
      requested: '15.5',
      asOfDate: '2026-10-01',
      lots: [
        { lotId: 'lot-null', lotCode: 'NO-EXP', expiryDate: null, createdAt: '2026-09-01T00:00:00.000Z', onHand: '10' },
        { lotId: 'lot-late', lotCode: 'LATE', expiryDate: '2026-12-01', createdAt: '2026-09-02T00:00:00.000Z', onHand: '5' },
        { lotId: 'lot-early-b', lotCode: 'EARLY-B', expiryDate: '2026-10-10', createdAt: '2026-09-05T00:00:00.000Z', onHand: '4' },
        { lotId: 'lot-early-a', lotCode: 'EARLY-A', expiryDate: '2026-10-10', createdAt: '2026-09-03T00:00:00.000Z', onHand: '6' },
        { lotId: 'lot-zero', lotCode: 'ZERO', expiryDate: '2026-10-05', createdAt: '2026-09-01T00:00:00.000Z', onHand: '0' },
      ],
    });

    expect(plan.requested).toBe('15.5');
    expect(plan.shortfall).toBe('0');
    expect(plan.expiredLots).toEqual([]);
    expect(plan.allocations).toEqual([
      { lotId: 'lot-early-a', lotCode: 'EARLY-A', expiryDate: '2026-10-10', available: '6', allocated: '6', expired: false },
      { lotId: 'lot-early-b', lotCode: 'EARLY-B', expiryDate: '2026-10-10', available: '4', allocated: '4', expired: false },
      { lotId: 'lot-late', lotCode: 'LATE', expiryDate: '2026-12-01', available: '5', allocated: '5', expired: false },
      { lotId: 'lot-null', lotCode: 'NO-EXP', expiryDate: null, available: '10', allocated: '0.5', expired: false },
    ]);
  });

  it('excludes expired lots by default, flags them in expiredLots, and computes shortfall', () => {
    const plan = planFefo({
      requested: '10',
      asOfDate: '2026-10-01',
      lots: [
        { lotId: 'lot-exp', lotCode: 'EXP-01', expiryDate: '2026-09-30', createdAt: '2026-08-01T00:00:00.000Z', onHand: '8' },
        { lotId: 'lot-ok', lotCode: 'OK-01', expiryDate: '2026-10-01', createdAt: '2026-08-15T00:00:00.000Z', onHand: '4' },
      ],
    });

    expect(plan.allocations).toEqual([
      { lotId: 'lot-ok', lotCode: 'OK-01', expiryDate: '2026-10-01', available: '4', allocated: '4', expired: false },
    ]);
    expect(plan.shortfall).toBe('6');
    expect(plan.expiredLots).toEqual([
      { lotId: 'lot-exp', lotCode: 'EXP-01', expiryDate: '2026-09-30', available: '8' },
    ]);
  });

  it('allows includeExpired when explicitly requested', () => {
    const plan = planFefo({
      requested: '10',
      asOfDate: '2026-10-01',
      includeExpired: true,
      lots: [
        { lotId: 'lot-exp', lotCode: 'EXP-01', expiryDate: '2026-09-30', createdAt: '2026-08-01T00:00:00.000Z', onHand: '8' },
        { lotId: 'lot-ok', lotCode: 'OK-01', expiryDate: '2026-10-15', createdAt: '2026-08-15T00:00:00.000Z', onHand: '4' },
      ],
    });

    expect(plan.shortfall).toBe('0');
    expect(plan.allocations.map((a) => [a.lotCode, a.allocated, a.expired])).toEqual([
      ['EXP-01', '8', true],
      ['OK-01', '2', false],
    ]);
  });

  it('computes exact calendar day differences and offsets', () => {
    expect(daysBetweenIsoDates('2026-10-01', '2026-10-01')).toBe(0);
    expect(daysBetweenIsoDates('2026-10-01', '2026-10-15')).toBe(14);
    expect(daysBetweenIsoDates('2026-10-01', '2026-09-25')).toBe(-6);
    expect(addDaysIsoDate('2026-10-01', 30)).toBe('2026-10-31');
  });
});
