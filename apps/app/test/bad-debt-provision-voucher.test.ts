// SPDX-License-Identifier: AGPL-3.0-only
// The entry the year-end bad-debt provision worksheet turns into (#8159): Dr 642 / Cr 2293 for a top-up, the reverse for a release, no entry otherwise, the key in the description, the expiry note in the memo, and the card's
// reading of an already-posted entry (the server's guard is in finance-bad-debt-provision-entry.db.test.ts).
import { describe, expect, it } from 'vitest';
import { badDebtKey, parseBadDebtKey, type BadDebtProvision } from '@ludy/kernel-contract';
import { BAD_DEBT_DESCRIPTION_MAX, badDebtVoucher, badDebtVoucherToJournalCopy, postedBadDebtProvision } from '../src/lib/bad-debt-provision-voucher.ts';

const OPTIONS = { body: 'Trích lập dự phòng phải thu khó đòi cuối năm', memo: 'Dự phòng: 3 hóa đơn', expiredNote: 'Thông tư 48 chỉ áp dụng đến hết 31/12/2026; kiểm tra văn bản thay thế trước khi ghi sổ' };

const view = (over: Partial<BadDebtProvision> = {}): BadDebtProvision => ({
  asOf: '2026-12-31',
  legalEntityId: '0190a000-0000-7000-8000-000000000001',
  rule: { source: 'Điều 6 khoản 2 điểm a TT48/2019/TT-BTC', validFrom: '2019-10-10', validTo: '2026-12-31', expired: false },
  rows: [],
  required: '2500000',
  existing: '1000000',
  difference: '1500000',
  kind: 'top_up',
  overrideCount: 0,
  undated: '0',
  truncated: false,
  provisional: true,
  ...over,
});

describe('badDebtVoucher', () => {
  it('tops up: Dr 642 / Cr 2293 for the difference, dated the reporting date, key first', () => {
    const result = badDebtVoucher(view(), OPTIONS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.voucher.date).toBe('2026-12-31');
    expect(result.voucher.description.startsWith(`${badDebtKey('2026-12-31')} `)).toBe(true);
    expect(parseBadDebtKey(result.voucher.description)).toBe('2026-12-31');
    expect(result.voucher.lines.map((l) => [l.account, l.debit, l.credit])).toEqual([
      ['642', '1500000', ''],
      ['2293', '', '1500000'],
    ]);
  });

  it('releases: Dr 2293 / Cr 642 for the difference without its sign', () => {
    const result = badDebtVoucher(view({ difference: '-500000', kind: 'release', existing: '3000000' }), OPTIONS);
    expect(result.ok && result.voucher.lines.map((l) => [l.account, l.debit, l.credit])).toEqual([
      ['2293', '500000', ''],
      ['642', '', '500000'],
    ]);
  });

  it('refuses to offer an entry when the read was cut, nothing differs, an amount is not whole dong or 2293 is on the debit side', () => {
    expect(badDebtVoucher(view({ truncated: true }), OPTIONS)).toEqual({ ok: false, block: 'truncated' });
    expect(badDebtVoucher(view({ difference: '0', kind: 'none' }), OPTIONS)).toEqual({ ok: false, block: 'nothing_to_post' });
    expect(badDebtVoucher(view({ difference: '1500000.5' }), OPTIONS)).toEqual({ ok: false, block: 'not_whole' });
    expect(badDebtVoucher(view({ existing: '-100', difference: '2500100' }), OPTIONS)).toEqual({ ok: false, block: 'negative_balance' });
  });

  it('carries the expiry note in each line memo only after the circular\'s last valid day', () => {
    const valid = badDebtVoucher(view(), OPTIONS);
    expect(valid.ok && valid.voucher.lines.every((l) => !l.memo.includes('31/12/2026'))).toBe(true);
    const late = badDebtVoucher(view({ asOf: '2027-01-31', rule: { source: 'x', validFrom: '2019-10-10', validTo: '2026-12-31', expired: true } }), OPTIONS);
    expect(late.ok && late.voucher.lines.every((l) => l.memo.includes('Thông tư 48 chỉ áp dụng đến hết 31/12/2026; kiểm tra văn bản thay thế trước khi ghi sổ'))).toBe(true);
  });

  it('keeps the description within the limit with the key intact', () => {
    const result = badDebtVoucher(view(), { ...OPTIONS, body: 'x'.repeat(500) });
    expect(result.ok && result.voucher.description.length).toBe(BAD_DEBT_DESCRIPTION_MAX);
    expect(result.ok && parseBadDebtKey(result.voucher.description)).toBe('2026-12-31');
  });

  it('hands the form its lines and the note', () => {
    const result = badDebtVoucher(view(), OPTIONS);
    if (!result.ok) throw new Error('expected an entry');
    const copy = badDebtVoucherToJournalCopy(result.voucher, 'note');
    expect(copy).toMatchObject({ date: '2026-12-31', note: 'note' });
    expect(copy.lines.map((l) => l.account)).toEqual(['642', '2293']);
  });
});

describe('postedBadDebtProvision', () => {
  const entry = (over: Record<string, unknown> = {}) => ({ id: 'e1', description: `${badDebtKey('2026-12-31')} Trích lập`, sourceType: 'finance.journal_voucher', lines: [{ accountCode: '642' }, { accountCode: '2293' }], reverses: null, reversedBy: null, ...over });
  it('finds a standing voucher with the key and a 2293 line', () => {
    expect(postedBadDebtProvision([entry()], '2026-12-31')?.id).toBe('e1');
  });
  it('ignores another date, a reversal, a reversed entry on/before asOf, another source and a voucher with no 2293 line', () => {
    expect(postedBadDebtProvision([entry()], '2025-12-31')).toBeNull();
    expect(postedBadDebtProvision([entry({ reverses: { id: 'x' } })], '2026-12-31')).toBeNull();
    expect(postedBadDebtProvision([entry({ reversedBy: { id: 'x' } })], '2026-12-31')).toBeNull();
    expect(postedBadDebtProvision([entry({ reversedBy: { id: 'x', entryDate: '2026-12-31' } })], '2026-12-31')).toBeNull();
    expect(postedBadDebtProvision([entry({ reversedBy: { id: 'x', entryDate: '2026-12-30' } })], '2026-12-31')).toBeNull();
    expect(postedBadDebtProvision([entry({ sourceType: 'finance.cash_voucher' })], '2026-12-31')).toBeNull();
    expect(postedBadDebtProvision([entry({ lines: [{ accountCode: '1111' }] })], '2026-12-31')).toBeNull();
  });
  it('treats an entry reversed AFTER asOf as still standing in the books of asOf (matches server guard)', () => {
    expect(postedBadDebtProvision([entry({ reversedBy: { id: 'x', entryDate: '2027-01-01' } })], '2026-12-31')?.id).toBe('e1');
  });
});
