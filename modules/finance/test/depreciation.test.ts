import { describe, expect, it } from 'vitest';
import { addMonths, broughtMonths, firstOfMonth, firstScheduledMonth, lastMonth, monthAmount, monthsBetween, remainingValue } from '../src/domain/depreciation.ts';

const asset = (cost: string, months: number, endedMonth: string | null = null) => ({ cost, startMonth: '2026-10-01', months, endedMonth });

describe('straight-line depreciation and allocation (#919)', () => {
  it('counts months across years', () => {
    expect(monthsBetween('2026-10-01', '2027-01-01')).toBe(3);
    expect(monthsBetween('2026-10-01', '2026-09-01')).toBe(-1);
    expect(addMonths('2026-10-01', 35)).toBe('2029-09-01');
    expect(addMonths('2026-12-01', 1)).toBe('2027-01-01');
    expect(lastMonth(asset('1', 36))).toBe('2029-09-01');
    expect(firstOfMonth('2026-10-21')).toBe('2026-10-01');
  });

  it('gives each month the cost over the months, rounded down, and the remainder to the last month', () => {
    const a = asset('10000000', 3);
    const amounts = [0, 1, 2].map((k) => monthAmount(a, addMonths('2026-10-01', k)));
    expect(amounts).toEqual(['3333333', '3333333', '3333334']);
    expect(amounts.reduce((acc, v) => acc + Number(v), 0)).toBe(10000000);
    // A cost with a fraction of a dong still adds up exactly.
    const b = asset('1000.5', 4);
    const parts = [0, 1, 2, 3].map((k) => monthAmount(b, addMonths('2026-10-01', k)));
    expect(parts).toEqual(['250', '250', '250', '250.5']);
    // An even split has no remainder.
    expect(monthAmount(asset('36000000', 36), '2029-09-01')).toBe('1000000');
  });

  it('counts nothing before the start, after the last month, or after an early end', () => {
    const a = asset('12000000', 12);
    expect(monthAmount(a, '2026-09-01')).toBe('0');
    expect(monthAmount(a, '2027-10-01')).toBe('0');
    const ended = asset('12000000', 12, '2026-12-01');
    expect(monthAmount(ended, '2026-12-01')).toBe('1000000');
    expect(monthAmount(ended, '2027-01-01')).toBe('0');
  });

  it('leaves what was not posted as the remaining value', () => {
    expect(remainingValue('12000000', ['1000000', '1000000'])).toBe('10000000');
    expect(remainingValue('1000', [])).toBe('1000');
  });
});

describe('an asset carried in with the opening balances (#6763)', () => {
  // Bought 2024-01 for 120,000,000 over 60 months; the opening entry (as at 2025-12-31) carries 214 with 24 months of use, 48,000,000.
  const carried = (extra: Partial<{ broughtForwardAmount: string; broughtForwardMonths: number; endedMonth: string | null }> = {}) => ({
    cost: '120000000',
    startMonth: '2024-01-01',
    months: 60,
    endedMonth: null as string | null,
    broughtForwardAmount: '48000000',
    broughtForwardMonths: 24,
    ...extra,
  });
  const schedule = (a: ReturnType<typeof carried>) => Array.from({ length: 60 }, (_, k) => monthAmount(a, addMonths('2024-01-01', k)));

  it('skips the months already used and spreads what is left over the months left', () => {
    const a = carried();
    expect(monthAmount(a, '2024-01-01')).toBe('0');
    expect(monthAmount(a, '2025-12-01')).toBe('0');
    expect(monthAmount(a, '2026-01-01')).toBe('2000000');
    expect(monthAmount(a, '2028-12-01')).toBe('2000000');
    expect(monthAmount(a, '2029-01-01')).toBe('0');
    expect(firstScheduledMonth(a)).toBe('2026-01-01');
    expect(broughtMonths(a)).toBe(24);
  });

  it('adds up to the cost exactly: the brought-forward amount plus every month still to post', () => {
    // An amount that does not divide evenly: the last month takes the remainder.
    const a = carried({ broughtForwardAmount: '50000001' });
    const parts = schedule(a).filter((v) => v !== '0');
    expect(parts).toHaveLength(36);
    expect(parts[0]).toBe('1944444');
    expect(parts[35]).toBe('1944459');
    const total = parts.reduce((acc, v) => acc + Number(v), 0);
    expect(total + 50000001).toBe(120000000);
  });

  it('posts nothing for a fully depreciated asset, and nothing after an early end', () => {
    const full = carried({ broughtForwardAmount: '120000000', broughtForwardMonths: 60 });
    expect(schedule(full).every((v) => v === '0')).toBe(true);
    const ended = carried({ endedMonth: '2026-06-01' });
    expect(monthAmount(ended, '2026-06-01')).toBe('2000000');
    expect(monthAmount(ended, '2026-07-01')).toBe('0');
  });

  it('is the old schedule when nothing is brought forward (the fields absent, or 0)', () => {
    const plain = { cost: '10000000', startMonth: '2026-10-01', months: 3, endedMonth: null };
    expect([0, 1, 2].map((k) => monthAmount(plain, addMonths('2026-10-01', k)))).toEqual(['3333333', '3333333', '3333334']);
    const zero = { ...plain, broughtForwardAmount: '0', broughtForwardMonths: 0 };
    expect([0, 1, 2].map((k) => monthAmount(zero, addMonths('2026-10-01', k)))).toEqual(['3333333', '3333333', '3333334']);
    expect(firstScheduledMonth(plain)).toBe('2026-10-01');
  });
});

