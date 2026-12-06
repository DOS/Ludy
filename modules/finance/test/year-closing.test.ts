// Year-end closing entries (#889) as pure functions: classes 5 to 8 to 911, then 911 to 4212.
import { describe, expect, it } from 'vitest';
import {
  carryResultDescription,
  carryResultKey,
  carryResultLines,
  closingLines,
  closingResult,
  isCarryResultVoucher,
  parseCarryResultKey,
} from '../src/domain/year-closing.ts';

const b = (accountCode: string, debit: string, credit: string) => ({ accountCode, debit, credit });

describe('year-end closing', () => {
  it('closes revenue and costs to 911 and a profit to 4212', () => {
    const lines = closingLines([
      b('6422', '600000', '0'),
      b('511', '0', '1000000'),
      b('632', '250000', '50000'),
      b('131', '1000000', '0'),
      b('711', '0', '0'),
    ]);
    expect(lines).toEqual([
      { account: '511', debit: '1000000', credit: '0' },
      { account: '911', debit: '0', credit: '1000000' },
      { account: '911', debit: '800000', credit: '0' },
      { account: '632', debit: '0', credit: '200000' },
      { account: '6422', debit: '0', credit: '600000' },
      { account: '911', debit: '200000', credit: '0' },
      { account: '4212', debit: '0', credit: '200000' },
    ]);
    expect(closingResult(lines)).toBe('200000');
    // Every line on one side, and the entry balances.
    const sum = (side: 'debit' | 'credit') => lines.reduce((t, l) => t + Number(l[side]), 0);
    expect(sum('debit')).toBe(sum('credit'));
  });

  it('closes a loss to the debit of 4212, sub-accounts on their own lines', () => {
    const lines = closingLines([b('5111', '0', '300000'), b('6422.VP', '500000', '0')]);
    expect(lines).toEqual([
      { account: '5111', debit: '300000', credit: '0' },
      { account: '911', debit: '0', credit: '300000' },
      { account: '911', debit: '500000', credit: '0' },
      { account: '6422.VP', debit: '0', credit: '500000' },
      { account: '4212', debit: '200000', credit: '0' },
      { account: '911', debit: '0', credit: '200000' },
    ]);
    expect(closingResult(lines)).toBe('-200000');
  });

  it('clears a balance left on 911 into the result, and has nothing to close for a closed year', () => {
    expect(closingLines([b('911', '0', '50000')])).toEqual([
      { account: '911', debit: '50000', credit: '0' },
      { account: '4212', debit: '0', credit: '50000' },
    ]);
    expect(closingLines([b('511', '100', '100'), b('331', '0', '5000')])).toEqual([]);
  });
});

describe('carry-forward from 4212 to 4211 (#6765)', () => {
  it('carries a profit (credit balance on 4212) as Dr 4212 / Cr 4211 using exact decimal arithmetic', () => {
    expect(carryResultLines({ debit: '0', credit: '123456789012345678' })).toEqual([
      { account: '4212', debit: '123456789012345678', credit: '0' },
      { account: '4211', debit: '0', credit: '123456789012345678' },
    ]);
    expect(carryResultLines({ debit: '250000', credit: '1000000' })).toEqual([
      { account: '4212', debit: '750000', credit: '0' },
      { account: '4211', debit: '0', credit: '750000' },
    ]);
  });

  it('carries a loss (debit balance on 4212) as Dr 4211 / Cr 4212', () => {
    expect(carryResultLines({ debit: '500000', credit: '100000' })).toEqual([
      { account: '4211', debit: '400000', credit: '0' },
      { account: '4212', debit: '0', credit: '400000' },
    ]);
  });

  it('returns empty lines when 4212 has zero balance', () => {
    expect(carryResultLines({ debit: '0', credit: '0' })).toEqual([]);
    expect(carryResultLines({ debit: '300000', credit: '300000' })).toEqual([]);
  });

  it('builds and parses the stable carry key and verifies expected voucher shape', () => {
    const desc = carryResultDescription(2026);
    expect(desc).toContain(carryResultKey(2026));
    expect(parseCarryResultKey(desc)).toBe(2026);
    expect(parseCarryResultKey('Phiếu kế toán thường')).toBeNull();

    const expected = {
      year: 2026,
      date: '2027-01-01',
      lines: carryResultLines({ debit: '0', credit: '500000' }),
      total: '500000',
    };
    const valid = {
      date: '2027-01-01',
      description: desc,
      total: '500000',
      lines: [
        { account: '4212', debit: '500000', credit: '0', party: null },
        { account: '4211', debit: '0', credit: '500000', party: null },
      ],
    };
    expect(isCarryResultVoucher(valid, expected)).toBe(true);
    expect(isCarryResultVoucher({ ...valid, date: '2027-01-02' }, expected)).toBe(false);
    expect(isCarryResultVoucher({ ...valid, total: '500001' }, expected)).toBe(false);
    expect(isCarryResultVoucher({ ...valid, lines: [{ ...valid.lines[0]!, party: { id: 'p1' } }, valid.lines[1]!] }, expected)).toBe(false);
  });
});
