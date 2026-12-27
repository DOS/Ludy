// SPDX-License-Identifier: AGPL-3.0-only
// Starting a voucher from a posted one (#6882): which counter lines a cash or bank voucher copies from its entry, and every case that is refused (a foreign-currency settlement, an entry that is not one cash line plus counter
// lines on one side, an amount that is not whole dong), and which journal entries a general journal voucher can start from.
import { describe, expect, it } from 'vitest';
import { isCopyableJournalEntry, journalCopyOf } from '../src/lib/journal-voucher.ts';
import { costObjectDraftOf, validateCostObjectDraft } from '../src/lib/costing-project-pnl.ts';
import { voucherCopyOf } from '../src/lib/vouchers.ts';

const line = (lineNo: number, accountCode: string, debit: string, credit: string) => ({ lineNo, accountCode, debit, credit });

describe('voucherCopyOf', () => {
  it('takes the credit lines of a receipt that are not the cash line', () => {
    const copy = voucherCopyOf({ type: 'cash_receipt', cashAccount: '1111', amount: '1500000' }, { lines: [line(1, '1111', '1500000', '0'), line(2, '5111', '0', '1000000'), line(3, '3331', '0', '500000')] });
    expect(copy).toEqual({ ok: true, lines: [{ account: '5111', amount: '1000000' }, { account: '3331', amount: '500000' }] });
  });

  it('takes the debit lines of a bank payment', () => {
    const copy = voucherCopyOf({ type: 'bank_debit', cashAccount: '1121', amount: '2000000.0000' }, { lines: [line(2, '6422', '2000000', '0.0000'), line(1, '1121', '0', '2000000.0000')] });
    expect(copy).toEqual({ ok: true, lines: [{ account: '6422', amount: '2000000' }] });
  });

  it('refuses a foreign-currency settlement', () => {
    expect(voucherCopyOf({ type: 'cash_payment', cashAccount: '1111', amount: '100', fxSettlements: [{}] }, { lines: [line(1, '331', '100', '0'), line(2, '1111', '0', '100')] })).toEqual({ ok: false, reason: 'foreign' });
  });

  it.each([
    ['a line on both sides', [line(1, '1111', '1000', '0'), line(2, '5111', '400', '1000'), line(3, '131', '0', '600')]],
    ['no counter line', [line(1, '1111', '1000', '0')]],
    ['a cash side that is not the voucher cash account', [line(1, '1121', '1000', '0'), line(2, '5111', '0', '1000')]],
    ['counter lines that do not add up to the amount', [line(1, '1111', '1000', '0'), line(2, '5111', '0', '900')]],
    ['a line with no amount', [line(1, '1111', '1000', '0'), line(2, '5111', '0', '1000'), line(3, '6422', '0', '0')]],
    ['an amount that is not whole dong', [line(1, '1111', '1000.5', '0'), line(2, '5111', '0', '1000.5')]],
  ])('refuses %s', (_name, lines) => {
    expect(voucherCopyOf({ type: 'cash_receipt', cashAccount: '1111', amount: '1000' }, { lines })).toEqual({ ok: false, reason: 'complex' });
  });

  it('refuses a voucher whose amount is not whole dong', () => {
    expect(voucherCopyOf({ type: 'cash_receipt', cashAccount: '1111', amount: '10.5' }, { lines: [line(1, '1111', '10.5', '0'), line(2, '5111', '0', '10.5')] })).toEqual({ ok: false, reason: 'complex' });
  });

  it('copies decimal-currency vouchers for Global USD orgs (#11618)', () => {
    const copy = voucherCopyOf(
      { type: 'cash_receipt', cashAccount: '1111', amount: '12.3400' },
      { lines: [line(1, '1111', '12.3400', '0'), line(2, '5111', '0', '10.0000'), line(3, '3331', '0', '2.3400')] },
      'USD',
    );
    expect(copy).toEqual({
      ok: true,
      lines: [
        { account: '5111', amount: '10' },
        { account: '3331', amount: '2.34' },
      ],
    });
  });
});

// #13204: a copy keeps the project, contract or department each line was posted with.
describe('cost tags of a copy', () => {
  const project = { kind: 'project' as const, code: 'PRJ-1', id: '01a19ca6-19cb-7247-9f55-7e37f6b02e03' };
  const contract = { kind: 'contract' as const, code: 'HD-9' };

  it('keeps the tag of each counter line of a cash or bank voucher, and none on an untagged one', () => {
    const copy = voucherCopyOf(
      { type: 'cash_payment', cashAccount: '1111', amount: '600' },
      { lines: [{ ...line(1, '6422', '300', '0'), costObject: project }, { ...line(2, '6421', '200', '0'), costObject: contract }, line(3, '6428', '100', '0'), line(4, '1111', '0', '600')] },
    );
    expect(copy).toEqual({
      ok: true,
      lines: [{ account: '6422', amount: '300', costObject: project }, { account: '6421', amount: '200', costObject: contract }, { account: '6428', amount: '100' }],
    });
  });

  it('keeps the tags of a journal voucher line by line', () => {
    const copy = journalCopyOf({ description: 'x', lines: [{ ...line(2, '5111', '0', '100'), costObject: contract }, line(1, '131', '100', '0')] });
    expect(copy.lines).toEqual([{ account: '131', debit: '100', credit: '' }, { account: '5111', debit: '', credit: '100', costObject: contract }]);
  });

  it('gives the form a draft that validates back to the same tag', () => {
    expect(validateCostObjectDraft(costObjectDraftOf(project))).toEqual({ ok: true, value: project });
    expect(validateCostObjectDraft(costObjectDraftOf(contract))).toEqual({ ok: true, value: contract });
    expect(validateCostObjectDraft(costObjectDraftOf(undefined))).toEqual({ ok: true, value: null });
  });
});

describe('journal vouchers', () => {
  it('copies the entries posted as journal vouchers that are not reversals', () => {
    expect(isCopyableJournalEntry({ sourceType: 'finance.journal_voucher', reverses: null })).toBe(true);
    expect(isCopyableJournalEntry({ sourceType: 'finance.journal_voucher', reverses: { id: 'e', entryDate: '2026-01-01' } })).toBe(false);
    expect(isCopyableJournalEntry({ sourceType: 'finance.cash_voucher', reverses: null })).toBe(false);
    expect(isCopyableJournalEntry({ sourceType: 'finance.purchase_document', reverses: null })).toBe(false);
  });

  it('takes the description and the lines in line order, an empty amount for a zero one', () => {
    expect(journalCopyOf({ description: 'Chi phí thuê tháng 11', lines: [line(2, '3388', '0', '5000000.0000'), line(1, '6427', '5000000', '0')] })).toEqual({
      description: 'Chi phí thuê tháng 11',
      lines: [
        { account: '6427', debit: '5000000', credit: '' },
        { account: '3388', debit: '', credit: '5000000' },
      ],
    });
  });
});
