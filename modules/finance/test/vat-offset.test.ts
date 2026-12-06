// SPDX-License-Identifier: AGPL-3.0-only
// The period-end VAT offset (#6766 step 2) as pure functions: Dr 3331 / Cr 133 for the smaller of the two balances, spread over the accounts in a fixed order, never below an account's own balance, 33312 left out,
// nothing when either side holds nothing, and the key and the voucher check that a stale or hand-made voucher fails.
import { describe, expect, it } from 'vitest';
import { isVatOffsetVoucher, parseVatOffsetKey, vatOffsetDescription, vatOffsetKey, vatOffsetLines, type VatOffsetBalance } from '../src/domain/vat-offset.ts';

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
