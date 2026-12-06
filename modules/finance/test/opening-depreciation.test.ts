// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { BF_214_MISMATCH, BF_OPENING_MOVED } from '@ludy/kernel-contract';
import { firstPostedMonth, openingDepreciationCheck, type BroughtForwardAsset } from '../src/domain/opening-depreciation.ts';

// Bought 2024-01, 24 months used by the opening date 2025-12-31: the first month Ludy posts is 2026-01.
const asset = (id: string, amount: string, over: Partial<BroughtForwardAsset> = {}): BroughtForwardAsset => ({ id, name: `Máy ${id}`, accumulatedAccount: '2141', amount, broughtMonths: 24, startMonth: '2024-01-01', ...over });
const opening = (credits: Record<string, string>, entryDate = '2025-12-31') => ({ entryDate, byAccount: new Map(Object.entries(credits)) });

describe('brought-forward depreciation against 214 of the opening entry (#6792)', () => {
  it('finds nothing open when the register matches the opening entry on every 214 account', () => {
    const check = openingDepreciationCheck([asset('a', '48000000'), asset('b', '12000000', { accumulatedAccount: '2142' })], opening({ '2141': '48000000', '2142': '12000000' }));
    expect(check.openingDate).toBe('2025-12-31');
    expect(check.accounts).toEqual([
      { account: '2141', registered: '48000000', opening: '48000000', difference: '0' },
      { account: '2142', registered: '12000000', opening: '12000000', difference: '0' },
    ]);
    expect(check.differences).toEqual([]);
    expect(check.moved).toEqual([]);
    expect(check.open).toBe(0);
  });

  it('sums the assets of an account and reports the difference as registered less opening, in decimal strings', () => {
    const check = openingDepreciationCheck([asset('a', '48000000.5'), asset('b', '10000000.25')], opening({ '2141': '48000000' }));
    expect(check.differences).toEqual([{ code: BF_214_MISMATCH, account: '2141', registered: '58000000.75', opening: '48000000', difference: '10000000.75' }]);
    expect(check.open).toBe(1);
    // The register states less than the entry: a negative difference.
    const less = openingDepreciationCheck([asset('a', '40000000')], opening({ '2141': '48000000' }));
    expect(less.differences[0]).toMatchObject({ registered: '40000000', opening: '48000000', difference: '-8000000' });
  });

  it('shows an account the opening entry holds and the register does not, and the other way round', () => {
    const check = openingDepreciationCheck([asset('a', '48000000'), asset('b', '5000000', { accumulatedAccount: '2143' })], opening({ '2141': '48000000', '2142': '3000000' }));
    expect(check.differences.map((d) => [d.account, d.registered, d.opening, d.difference])).toEqual([
      ['2142', '0', '3000000', '-3000000'],
      ['2143', '5000000', '0', '5000000'],
    ]);
    expect(check.open).toBe(2);
  });

  it('sets the opening entry net credit, so a debit on 214 lowers it (the caller passes credit less debit)', () => {
    expect(openingDepreciationCheck([asset('a', '30000000')], opening({ '2141': '30000000' })).open).toBe(0);
  });

  it('flags an asset whose first month to post is not the month after the opening entry in force', () => {
    // The opening entry was posted again as at 2025-11-30: the books now start in 2025-12, but the asset's schedule posts from 2026-01.
    const check = openingDepreciationCheck([asset('a', '48000000')], opening({ '2141': '48000000' }, '2025-11-30'));
    expect(check.differences).toEqual([]);
    expect(check.moved).toEqual([{ code: BF_OPENING_MOVED, assetId: 'a', name: 'Máy a', scheduledFrom: '2026-01', openingFrom: '2025-12' }]);
    expect(check.open).toBe(1);
    // The last day of a month: the books start the next month, which is what the schedule has.
    expect(openingDepreciationCheck([asset('a', '48000000')], opening({ '2141': '48000000' }, '2025-12-31')).moved).toEqual([]);
    // Across a year end.
    expect(openingDepreciationCheck([asset('a', '1', { startMonth: '2025-06-01', broughtMonths: 7 })], opening({ '2141': '1' }, '2025-12-31')).moved).toEqual([]);
  });

  it('takes the first month to post from the day after the opening date, as the register create check does, for a date that is not a month end', () => {
    expect(firstPostedMonth('2025-12-31')).toBe('2026-01');
    expect(firstPostedMonth('2026-02-28')).toBe('2026-03');
    expect(firstPostedMonth('2024-02-29')).toBe('2024-03');
    // The 1st and mid-month: the books start in that same month, and the months brought forward stop just before it.
    expect(firstPostedMonth('2026-01-01')).toBe('2026-01');
    expect(firstPostedMonth('2025-12-15')).toBe('2025-12');
    // Registered against an opening entry as at 2026-01-01: 24 months from 2024-01 end with 2025-12, and the schedule posts from 2026-01.
    const onFirst = openingDepreciationCheck([asset('a', '48000000')], opening({ '2141': '48000000' }, '2026-01-01'));
    expect(onFirst.moved).toEqual([]);
    // As at 2025-12-15 the books start in 2025-12: 23 months from 2024-01 end with 2025-11.
    const midMonth = openingDepreciationCheck([asset('a', '46000000', { broughtMonths: 23 })], opening({ '2141': '46000000' }, '2025-12-15'));
    expect(midMonth.moved).toEqual([]);
  });

  it('flags every asset, and no account difference, when the opening entry is gone', () => {
    const check = openingDepreciationCheck([asset('a', '48000000'), asset('b', '1000000')], null);
    expect(check.openingDate).toBeNull();
    expect(check.differences).toEqual([]);
    expect(check.moved.map((m) => [m.assetId, m.scheduledFrom, m.openingFrom])).toEqual([
      ['a', '2026-01', null],
      ['b', '2026-01', null],
    ]);
    expect(check.accounts).toEqual([{ account: '2141', registered: '49000000', opening: '0', difference: '49000000' }]);
    expect(check.open).toBe(2);
  });

  it('treats an asset without an accumulated account as 214', () => {
    const check = openingDepreciationCheck([asset('a', '5', { accumulatedAccount: null })], opening({ '214': '5' }));
    expect(check.accounts).toEqual([{ account: '214', registered: '5', opening: '5', difference: '0' }]);
  });
});
