// SPDX-License-Identifier: AGPL-3.0-only
// The year-end CIT entry (#6710, slice 2) as pure functions: the key in the description, the expense account of the books (821 under Circular 133, 82111 under Circular 99), the amount (the year's estimate less the credits on
// 3334, to the dong, half up, 0 when not above 0) and the exact shape of the voucher the approval accepts. The preparer, the guard and the approval run on PostgreSQL in apps/kernel/test/finance-cit-proposal.db.test.ts.
import { describe, expect, it } from 'vitest';
import { CIT_PAYABLE_ACCOUNT, CIT_PRIOR_PATTERN, citAmount, citDescription, citExpenseAccount, citKey, citTrueUpDescription, citVoucherLines, isCitTrueUpVoucher, isCitVoucher, isPriorYearTrueUp, parseCitKey, parseCitPriorYear } from '../src/domain/cit-proposal.ts';

describe('the key', () => {
  it('is a tag with the year, found in the description it is part of', () => {
    expect(citKey(2026)).toBe('[cit:2026]');
    expect(citDescription(2026)).toBe('Chi phí thuế TNDN năm 2026, ước tính [cit:2026]');
    expect(parseCitKey(citDescription(2026))).toBe(2026);
    expect(parseCitKey('Trích trước chi phí [cit:2031] của năm sau')).toBe(2031);
  });

  it('is absent from a description that has none or a malformed one', () => {
    expect(parseCitKey('Chi phí thuế TNDN năm 2026')).toBeNull();
    expect(parseCitKey('[cit:26]')).toBeNull();
    expect(parseCitKey('[cit:20266]')).toBeNull();
    expect(parseCitKey('[fee-accrual:shopee:2026-10]')).toBeNull();
  });
});

describe('the prior-year true-up tag', () => {
  it('is not a key of the current year\'s entry, so a true-up neither blocks nor is blocked by it', () => {
    expect(parseCitPriorYear('Điều chỉnh thuế TNDN năm 2025 [cit-prior:2025]')).toBe(2025);
    expect(parseCitKey('Điều chỉnh thuế TNDN năm 2025 [cit-prior:2025]')).toBeNull();
    expect(parseCitPriorYear(citDescription(2026))).toBeNull();
    // The database's pattern: bracket expressions for the literal brackets, the year as the one group (it runs on PostgreSQL in finance-cit-estimate.db.test.ts).
    expect(CIT_PRIOR_PATTERN).toBe('[[]cit-prior:([0-9]{4})[]]');
  });

  it('counts as a true-up only for an earlier year than the estimate\'s, never for the year itself or a later one', () => {
    expect(isPriorYearTrueUp('Điều chỉnh [cit-prior:2025]', 2026)).toBe(true);
    expect(isPriorYearTrueUp('Điều chỉnh [cit-prior:2025]', 2025)).toBe(false);
    expect(isPriorYearTrueUp('Điều chỉnh [cit-prior:2027]', 2026)).toBe(false);
    expect(isPriorYearTrueUp(citDescription(2026), 2026)).toBe(false);
    expect(isPriorYearTrueUp('Không có nhãn', 2026)).toBe(false);
  });
});

describe('the expense account of the books', () => {
  it('is 82111 under Circular 99 and 821 under Circular 133 (whose chart has no 8211)', () => {
    expect(citExpenseAccount('tt99')).toBe('82111');
    expect(citExpenseAccount('tt133')).toBe('821');
    expect(citExpenseAccount('anything else')).toBe('821');
  });
});

describe('citAmount: the estimate less the credits already on 3334', () => {
  it('is the difference when the estimate is above the credits', () => {
    expect(citAmount('135000000', '120000000')).toBe('15000000');
    expect(citAmount('90000000', '0')).toBe('90000000');
  });

  it('is 0 when the credits cover the estimate or the estimate is 0', () => {
    expect(citAmount('135000000', '135000000')).toBe('0');
    expect(citAmount('100', '250')).toBe('0');
    expect(citAmount('0', '0')).toBe('0');
  });

  it('rounds to the dong, half up, and is 0 when the rounded difference is 0', () => {
    expect(citAmount('100.5', '0')).toBe('101');
    expect(citAmount('100.4', '0')).toBe('100');
    expect(citAmount('10.4', '10')).toBe('0');
    expect(citAmount('10.5', '10')).toBe('1');
  });
});

describe('the voucher', () => {
  const expected = { year: 2026, date: '2026-12-31', account: '821', amount: '15000000' };
  const line = (account: string, debit: string, credit: string, party: unknown = null) => ({ account, debit, credit, party });
  const voucher = {
    date: '2026-12-31',
    description: citDescription(2026),
    total: '15000000',
    lines: [line('821', '15000000', '0'), line(CIT_PAYABLE_ACCOUNT, '0', '15000000')],
  };

  it('has two lines: Dr the expense account, Cr 3334, for the amount', () => {
    expect(citVoucherLines('821', '15000000')).toEqual([
      { account: '821', debit: '15000000', credit: '0' },
      { account: '3334', debit: '0', credit: '15000000' },
    ]);
    expect(isCitVoucher(voucher, expected)).toBe(true);
    expect(isCitVoucher({ ...voucher, lines: [line('82111', '15000000', '0'), line('3334', '0', '15000000')] }, { ...expected, account: '82111' })).toBe(true);
  });

  it('is refused when the date, the description, the amount, the account or the shape is not exactly that', () => {
    expect(isCitVoucher({ ...voucher, date: '2026-12-30' }, expected)).toBe(false);
    expect(isCitVoucher({ ...voucher, description: 'Chi phí thuế TNDN năm 2026 [cit:2026]' }, expected)).toBe(false);
    expect(isCitVoucher({ ...voucher, total: '16000000', lines: [line('821', '16000000', '0'), line('3334', '0', '16000000')] }, expected)).toBe(false);
    expect(isCitVoucher({ ...voucher, lines: [line('8211', '15000000', '0'), line('3334', '0', '15000000')] }, expected)).toBe(false);
    expect(isCitVoucher({ ...voucher, lines: [line('821', '15000000', '0'), line('3335', '0', '15000000')] }, expected)).toBe(false);
    expect(isCitVoucher({ ...voucher, lines: [line('3334', '0', '15000000'), line('821', '15000000', '0')] }, expected)).toBe(false);
    expect(isCitVoucher({ ...voucher, lines: [line('821', '15000000', '0', { id: 'p' }), line('3334', '0', '15000000')] }, expected)).toBe(false);
    expect(isCitVoucher({ ...voucher, lines: [line('821', '10000000', '0'), line('821', '5000000', '0'), line('3334', '0', '15000000')] }, expected)).toBe(false);
    expect(isCitVoucher(voucher, { ...expected, year: 2027 })).toBe(false);
  });
});

describe('the prior-year true-up voucher the form builds', () => {
  const line = (account: string, debit: string, credit: string, party: unknown = null) => ({ account, debit, credit, party });
  const voucher = { date: '2026-03-15', description: citTrueUpDescription(2025), total: '7000000', lines: [line('821', '7000000', '0'), line('3334', '0', '7000000')] };

  it('describes the year it corrects and carries the reserved tag', () => {
    expect(citTrueUpDescription(2025)).toBe('Điều chỉnh thuế TNDN của năm 2025, ghi bổ sung [cit-prior:2025]');
    expect(parseCitPriorYear(citTrueUpDescription(2025))).toBe(2025);
    expect(parseCitKey(citTrueUpDescription(2025))).toBeNull();
  });

  it('is exactly Dr expense / Cr 3334 for one amount, no party, dated after the corrected year', () => {
    expect(isCitTrueUpVoucher(voucher, { year: 2025, account: '821' })).toBe(true);
    expect(isCitTrueUpVoucher({ ...voucher, lines: [line('82111', '7000000', '0'), line('3334', '0', '7000000')] }, { year: 2025, account: '82111' })).toBe(true);
    // The wrong account for the books, another amount on a line, a party, a third line, another description, the year itself or an earlier date.
    expect(isCitTrueUpVoucher(voucher, { year: 2025, account: '82111' })).toBe(false);
    expect(isCitTrueUpVoucher({ ...voucher, lines: [line('821', '7000000', '0'), line('3334', '0', '6000000')] }, { year: 2025, account: '821' })).toBe(false);
    expect(isCitTrueUpVoucher({ ...voucher, lines: [line('821', '7000000', '0', { id: 'p' }), line('3334', '0', '7000000')] }, { year: 2025, account: '821' })).toBe(false);
    expect(isCitTrueUpVoucher({ ...voucher, lines: [...voucher.lines, line('1121', '0', '0')] }, { year: 2025, account: '821' })).toBe(false);
    expect(isCitTrueUpVoucher({ ...voucher, description: 'Gõ tay [cit-prior:2025]' }, { year: 2025, account: '821' })).toBe(false);
    expect(isCitTrueUpVoucher({ ...voucher, date: '2025-12-31' }, { year: 2025, account: '821' })).toBe(false);
    expect(isCitTrueUpVoucher(voucher, { year: 2024, account: '821' })).toBe(false);
  });
});
