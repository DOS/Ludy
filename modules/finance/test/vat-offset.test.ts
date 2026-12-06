// SPDX-License-Identifier: AGPL-3.0-only
// The period-end VAT offset (#6766 step 2) as pure functions: Dr 3331 / Cr 133 for the smaller of the two balances, spread over the accounts in a fixed order, never below an account's own balance, 33312 left out,
// nothing when either side holds nothing, and the key and the voucher check that a stale or hand-made voucher fails.
import { describe, expect, it } from 'vitest';
import { isVatOffsetVoucher, parseVatOffsetKey, vatOffsetDescription, vatOffsetKey, vatOffsetLines, vatOffsetPlan, type VatOffsetBalance } from '../src/domain/vat-offset.ts';

const bal = (accountCode: string, debit: string, credit: string): VatOffsetBalance => ({ accountCode, debit, credit });

describe('vatOffsetLines', () => {
  it('offsets the smaller side: the output side is spread over 3331 then 33311, the input side over 1331 then 1332', () => {
    const lines = vatOffsetLines([bal('1331', '500000', '0'), bal('1332', '200000', '0'), bal('3331', '0', '450000'), bal('33311', '0', '100000')]);
    expect(lines).toEqual([
      { account: '3331', debit: '450000', credit: '0' },
      { account: '33311', debit: '100000', credit: '0' },
      { account: '1331', debit: '0', credit: '500000' },
      { account: '1332', debit: '0', credit: '50000' },
    ]);
  });

  it('offsets the whole input when it is the smaller side, taking the output from 3331 first', () => {
    expect(vatOffsetLines([bal('1331', '300000', '0'), bal('3331', '0', '500000'), bal('33311', '0', '200000')])).toEqual([
      { account: '3331', debit: '300000', credit: '0' },
      { account: '1331', debit: '0', credit: '300000' },
    ]);
  });

  it('nets each account on its own side, so a refund or a reversal lowers the balance', () => {
    expect(vatOffsetLines([bal('1331', '500000', '120000'), bal('3331', '300000', '1000000')])).toEqual([
      { account: '3331', debit: '380000', credit: '0' },
      { account: '1331', debit: '0', credit: '380000' },
    ]);
  });

  it('leaves out 33312 (the VAT on imports) and any account on the wrong side, and keeps a bare 133 as the last input account', () => {
    expect(vatOffsetLines([bal('1331', '100000', '0'), bal('133', '50000', '0'), bal('3331', '0', '1000000'), bal('33312', '0', '999999'), bal('1332', '0', '70000')])).toEqual([
      { account: '3331', debit: '150000', credit: '0' },
      { account: '1331', debit: '0', credit: '100000' },
      { account: '133', debit: '0', credit: '50000' },
    ]);
  });

  it('is empty when either side holds nothing, or sits on the other side', () => {
    expect(vatOffsetLines([])).toEqual([]);
    expect(vatOffsetLines([bal('1331', '500000', '0')])).toEqual([]);
    expect(vatOffsetLines([bal('3331', '0', '500000')])).toEqual([]);
    expect(vatOffsetLines([bal('1331', '0', '500000'), bal('3331', '500000', '0')])).toEqual([]);
    expect(vatOffsetLines([bal('1331', '500000', '500000'), bal('3331', '0', '500000')])).toEqual([]);
  });

  it('keeps exact decimals and never goes through a JS number', () => {
    expect(vatOffsetLines([bal('1331', '123456789012345678.25', '0'), bal('3331', '0', '123456789012345678.75')])).toEqual([
      { account: '3331', debit: '123456789012345678.25', credit: '0' },
      { account: '1331', debit: '0', credit: '123456789012345678.25' },
    ]);
  });
});

describe('accounts by prefix (#6838)', () => {
  const books = [
    bal('1332.X', '20000', '0'),
    bal('1331.HN', '40000', '0'),
    bal('1331', '100000', '0'),
    bal('33311', '0', '100000'),
    bal('3331.HN', '0', '50000'),
    bal('3331', '0', '200000'),
    // Under 33312 (the VAT on imports): left out, sub-account or not.
    bal('33312', '0', '999999'),
    bal('33312.X', '0', '999999'),
  ];

  it('reads an organisation sub-account with its parent and takes from the accounts in a fixed order, 133 itself last', () => {
    expect(vatOffsetLines(books)).toEqual([
      { account: '3331', debit: '160000', credit: '0' },
      { account: '1331', debit: '0', credit: '100000' },
      { account: '1331.HN', debit: '0', credit: '40000' },
      { account: '1332.X', debit: '0', credit: '20000' },
    ]);
    expect(vatOffsetLines([bal('133', '10000', '0'), bal('1331.HN', '30000', '0'), bal('3331', '0', '100000')])).toEqual([
      { account: '3331', debit: '40000', credit: '0' },
      { account: '1331.HN', debit: '0', credit: '30000' },
      { account: '133', debit: '0', credit: '10000' },
    ]);
  });

  it('spreads the output side over 3331, its sub-accounts and 33311 by code, each up to its own balance', () => {
    expect(vatOffsetLines([bal('1331', '300000', '0'), bal('33311', '0', '400000'), bal('3331.HN', '0', '50000'), bal('3331', '0', '100000')])).toEqual([
      { account: '3331', debit: '100000', credit: '0' },
      { account: '3331.HN', debit: '50000', credit: '0' },
      { account: '33311', debit: '150000', credit: '0' },
      { account: '1331', debit: '0', credit: '300000' },
    ]);
  });

  it('gives the same voucher whatever order the books are read in', () => {
    const expected = vatOffsetLines(books);
    expect(vatOffsetLines([...books].reverse())).toEqual(expected);
    expect(vatOffsetLines([...books.slice(3), ...books.slice(0, 3)])).toEqual(expected);
  });

  it('says what is offset and what 133 holds after it, for the filed return to be set beside', () => {
    const plan = vatOffsetPlan([bal('1331', '500000', '0'), bal('1332', '200000', '0'), bal('3331', '0', '450000'), bal('33311', '0', '100000')]);
    expect(plan).toMatchObject({ amount: '550000', inputBalance: '700000', inputAfter: '150000', outputBalance: '550000' });
    expect(vatOffsetPlan([bal('1331', '100000', '0'), bal('3331', '0', '300000')])).toMatchObject({ amount: '100000', inputBalance: '100000', inputAfter: '0', outputBalance: '300000' });
    // Nothing to offset: 133 keeps what it holds.
    expect(vatOffsetPlan([bal('1331', '100000', '0')])).toMatchObject({ lines: [], amount: '0', inputBalance: '100000', inputAfter: '100000', outputBalance: '0' });
    expect(vatOffsetPlan([])).toMatchObject({ lines: [], amount: '0', inputAfter: '0' });
  });
});

describe('the key and the check', () => {
  it('writes and reads the key of a month and of a quarter, and nothing else', () => {
    expect(vatOffsetKey('2026-09')).toBe('[vat-offset:2026-09]');
    expect(parseVatOffsetKey(vatOffsetDescription('2026-09'))).toBe('2026-09');
    expect(parseVatOffsetKey(vatOffsetDescription('2026-Q3'))).toBe('2026-Q3');
    expect(parseVatOffsetKey('Bù trừ [vat-offset:2026-13x]')).toBeNull();
    // A key that names no VAT period is no key: a month 13, a year before 2000, a quarter 5.
    expect(parseVatOffsetKey('Bù trừ [vat-offset:2026-13]')).toBeNull();
    expect(parseVatOffsetKey('Bù trừ [vat-offset:1999-01]')).toBeNull();
    expect(parseVatOffsetKey('Bù trừ [vat-offset:2026-Q5]')).toBeNull();
    expect(parseVatOffsetKey('Phiếu kế toán thường')).toBeNull();
  });

  const expected = { period: '2026-09', date: '2026-09-30', total: '300000', lines: vatOffsetLines([bal('1331', '300000', '0'), bal('3331', '0', '500000')]) };
  const line = (account: string, debit: string, credit: string, party: unknown = null) => ({ account, debit, credit, party });
  const voucher = { date: '2026-09-30', description: vatOffsetDescription('2026-09'), total: '300000', lines: [line('3331', '300000', '0'), line('1331', '0', '300000')] };

  it('accepts exactly the expected voucher and refuses a changed date, description, total, line or party', () => {
    expect(isVatOffsetVoucher(voucher, expected)).toBe(true);
    expect(isVatOffsetVoucher({ ...voucher, date: '2026-10-01' }, expected)).toBe(false);
    expect(isVatOffsetVoucher({ ...voucher, description: `${voucher.description} sửa` }, expected)).toBe(false);
    expect(isVatOffsetVoucher({ ...voucher, total: '300001' }, expected)).toBe(false);
    expect(isVatOffsetVoucher({ ...voucher, lines: [line('3331', '300000', '0')] }, expected)).toBe(false);
    expect(isVatOffsetVoucher({ ...voucher, lines: [line('33311', '300000', '0'), line('1331', '0', '300000')] }, expected)).toBe(false);
    expect(isVatOffsetVoucher({ ...voucher, lines: [line('3331', '300000', '0', { id: 'x' }), line('1331', '0', '300000')] }, expected)).toBe(false);
  });
});
