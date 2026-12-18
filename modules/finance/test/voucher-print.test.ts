// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  buildPurchaseJournal,
  buildSalesJournal,
  money,
  sum,
  type JournalLineDraft,
  type ProposedLine,
} from '@ludy/l10n-vn';
import { buildVoucherPrintLinesFromJournal, type JournalLineForPrint } from '../src/voucher-print.ts';

function toPrintRows(drafts: readonly JournalLineDraft[]): JournalLineForPrint[] {
  return drafts.map((d) => ({
    account_code: d.accountCode,
    debit: d.debit,
    credit: d.credit,
    memo: d.memo,
  }));
}

function makeLine(over: Partial<ProposedLine> & { amount: string; account: string }): ProposedLine {
  return {
    lineNo: 1,
    description: 'Dịch vụ',
    unit: null,
    quantity: null,
    unitPrice: null,
    vatRate: '10%',
    reason: 'test',
    ...over,
  };
}

function assertExactAccountTotals(
  input: readonly JournalLineForPrint[],
  output: ReturnType<typeof buildVoucherPrintLinesFromJournal>,
) {
  const expectedDebits = new Map<string, ReturnType<typeof money>>();
  const expectedCredits = new Map<string, ReturnType<typeof money>>();
  for (const row of input) {
    const d = money(row.debit);
    const c = money(row.credit);
    if (d.greaterThan(0)) expectedDebits.set(row.account_code, (expectedDebits.get(row.account_code) ?? money(0)).plus(d));
    if (c.greaterThan(0)) expectedCredits.set(row.account_code, (expectedCredits.get(row.account_code) ?? money(0)).plus(c));
  }

  const actualDebits = new Map<string, ReturnType<typeof money>>();
  const actualCredits = new Map<string, ReturnType<typeof money>>();
  for (const line of output) {
    const amt = money(line.amount);
    if (line.debitAccount) actualDebits.set(line.debitAccount, (actualDebits.get(line.debitAccount) ?? money(0)).plus(amt));
    if (line.creditAccount) actualCredits.set(line.creditAccount, (actualCredits.get(line.creditAccount) ?? money(0)).plus(amt));
  }

  expect([...actualDebits.keys()].sort()).toEqual([...expectedDebits.keys()].sort());
  expect([...actualCredits.keys()].sort()).toEqual([...expectedCredits.keys()].sort());
  for (const [acct, total] of expectedDebits) {
    expect(actualDebits.get(acct)?.equals(total), `debit total for ${acct}`).toBe(true);
  }
  for (const [acct, total] of expectedCredits) {
    expect(actualCredits.get(acct)?.equals(total), `credit total for ${acct}`).toBe(true);
  }
  const totalDebit = sum([...actualDebits.values()]);
  const totalCredit = sum([...actualCredits.values()]);
  expect(totalDebit.equals(totalCredit)).toBe(true);
}

describe('buildVoucherPrintLinesFromJournal', () => {
  it('pairs a standard purchase journal with VAT 1331 and payable 331', () => {
    const drafts = buildPurchaseJournal([makeLine({ account: '6422', amount: '100' })], '10', 'HĐ mua hàng');
    const rows = toPrintRows(drafts);
    const lines = buildVoucherPrintLinesFromJournal(rows);

    expect(lines).toEqual([
      { debitAccount: '6422', creditAccount: '331', amount: '100', currency: 'VND', memo: 'HĐ mua hàng' },
      { debitAccount: '1331', creditAccount: '331', amount: '10', currency: 'VND', memo: 'Thuế GTGT HĐ mua hàng' },
    ]);
    assertExactAccountTotals(rows, lines);
  });

  it('preserves VAT 1331 on purchase credit-memo / adjustment journals (Dr 331 = 110 / Cr 6422 = 100 + Cr 1331 = 10)', () => {
    const drafts = buildPurchaseJournal([makeLine({ account: '6422', amount: '-100' })], '-10', 'HĐ điều chỉnh giảm mua');
    const rows = toPrintRows(drafts);
    const lines = buildVoucherPrintLinesFromJournal(rows);

    expect(lines).toEqual([
      { debitAccount: '331', creditAccount: '6422', amount: '100', currency: 'VND', memo: 'HĐ điều chỉnh giảm mua' },
      { debitAccount: '331', creditAccount: '1331', amount: '10', currency: 'VND', memo: 'Thuế GTGT HĐ điều chỉnh giảm mua' },
    ]);
    assertExactAccountTotals(rows, lines);
  });

  it('preserves every opposing and VAT line on M-to-N split purchase journals', () => {
    const drafts = buildPurchaseJournal(
      [
        makeLine({ lineNo: 1, account: '156', amount: '150' }),
        makeLine({ lineNo: 2, account: '6422', amount: '-50' }),
      ],
      '10',
      'HĐ mua có chiết khấu',
    );
    const rows = toPrintRows(drafts);
    const lines = buildVoucherPrintLinesFromJournal(rows);

    expect(lines).toEqual([
      { debitAccount: '156', creditAccount: '6422', amount: '50', currency: 'VND', memo: 'HĐ mua có chiết khấu' },
      { debitAccount: '156', creditAccount: '331', amount: '100', currency: 'VND', memo: 'HĐ mua có chiết khấu' },
      { debitAccount: '1331', creditAccount: '331', amount: '10', currency: 'VND', memo: 'Thuế GTGT HĐ mua có chiết khấu' },
    ]);
    assertExactAccountTotals(rows, lines);
  });

  it('preserves both 1331 and 1332 VAT lines on mixed fixed-asset purchase credit memos', () => {
    const drafts = buildPurchaseJournal(
      [
        makeLine({ lineNo: 1, account: '211', amount: '-30000000', vatRate: '10%' }),
        makeLine({ lineNo: 2, account: '6422', amount: '-1000000', vatRate: '10%' }),
      ],
      '-3100000',
      'Điều chỉnh giảm TSCĐ và dịch vụ',
    );
    const rows = toPrintRows(drafts);
    const lines = buildVoucherPrintLinesFromJournal(rows);

    expect(lines.some((l) => l.debitAccount === '331' && l.creditAccount === '1331' && l.amount === '100000')).toBe(true);
    expect(lines.some((l) => l.debitAccount === '331' && l.creditAccount === '1332' && l.amount === '3000000')).toBe(true);
    assertExactAccountTotals(rows, lines);
  });

  it('pairs a standard sale journal with VAT 3331 and receivable 131', () => {
    const drafts = buildSalesJournal([makeLine({ account: '511', amount: '100' })], '10', 'HĐ bán hàng');
    const rows = toPrintRows(drafts);
    const lines = buildVoucherPrintLinesFromJournal(rows);

    expect(lines).toEqual([
      { debitAccount: '131', creditAccount: '511', amount: '100', currency: 'VND', memo: 'HĐ bán hàng' },
      { debitAccount: '131', creditAccount: '3331', amount: '10', currency: 'VND', memo: 'Thuế GTGT HĐ bán hàng' },
    ]);
    assertExactAccountTotals(rows, lines);
  });

  it('preserves VAT 3331 on sales credit-memo / adjustment journals (TT133 and TT99)', () => {
    const tt133Rows = toPrintRows(buildSalesJournal([makeLine({ account: '511', amount: '-100' })], '-10', 'HĐ điều chỉnh bán TT133', 'tt133'));
    const tt133Lines = buildVoucherPrintLinesFromJournal(tt133Rows);
    expect(tt133Lines).toEqual([
      { debitAccount: '511', creditAccount: '131', amount: '100', currency: 'VND', memo: 'HĐ điều chỉnh bán TT133' },
      { debitAccount: '3331', creditAccount: '131', amount: '10', currency: 'VND', memo: 'Thuế GTGT HĐ điều chỉnh bán TT133' },
    ]);
    assertExactAccountTotals(tt133Rows, tt133Lines);

    const tt99Rows = toPrintRows(buildSalesJournal([makeLine({ account: '511', amount: '-100' })], '-10', 'HĐ điều chỉnh bán TT99', 'tt99'));
    const tt99Lines = buildVoucherPrintLinesFromJournal(tt99Rows);
    expect(tt99Lines).toEqual([
      { debitAccount: '521', creditAccount: '131', amount: '100', currency: 'VND', memo: 'HĐ điều chỉnh bán TT99' },
      { debitAccount: '3331', creditAccount: '131', amount: '10', currency: 'VND', memo: 'Thuế GTGT HĐ điều chỉnh bán TT99' },
    ]);
    assertExactAccountTotals(tt99Rows, tt99Lines);
  });

  it('preserves every line on M-to-N mixed TT99 sales adjustment journals', () => {
    const rows = toPrintRows(
      buildSalesJournal(
        [
          makeLine({ lineNo: 1, account: '5111', amount: '100' }),
          makeLine({ lineNo: 2, account: '5112', amount: '-40' }),
        ],
        '6',
        'HĐ bán có giảm trừ',
        'tt99',
      ),
    );
    const lines = buildVoucherPrintLinesFromJournal(rows);

    expect(lines).toEqual([
      { debitAccount: '131', creditAccount: '5111', amount: '60', currency: 'VND', memo: 'HĐ bán có giảm trừ' },
      { debitAccount: '521', creditAccount: '5111', amount: '40', currency: 'VND', memo: 'HĐ bán có giảm trừ' },
      { debitAccount: '131', creditAccount: '3331', amount: '6', currency: 'VND', memo: 'Thuế GTGT HĐ bán có giảm trừ' },
    ]);
    assertExactAccountTotals(rows, lines);
  });

  it('maintains exact decimal precision without JS float rounding errors', () => {
    const rows: JournalLineForPrint[] = [
      { account_code: '331', debit: '1100000000000.1357', credit: '0', memo: 'Adj' },
      { account_code: '6422', debit: '0', credit: '1000000000000.1234', memo: 'Adj' },
      { account_code: '1331', debit: '0', credit: '100000000000.0123', memo: 'Thuế GTGT Adj' },
    ];
    const lines = buildVoucherPrintLinesFromJournal(rows);

    expect(lines).toEqual([
      { debitAccount: '331', creditAccount: '6422', amount: '1000000000000.1234', currency: 'VND', memo: 'Adj' },
      { debitAccount: '331', creditAccount: '1331', amount: '100000000000.0123', currency: 'VND', memo: 'Thuế GTGT Adj' },
    ]);
    assertExactAccountTotals(rows, lines);
  });

  it('never drops residual lines if given an unbalanced input', () => {
    const rows: JournalLineForPrint[] = [
      { account_code: '331', debit: '100', credit: '0', memo: 'Base' },
      { account_code: '6422', debit: '0', credit: '90', memo: 'Expense' },
    ];
    const lines = buildVoucherPrintLinesFromJournal(rows);

    expect(lines).toEqual([
      { debitAccount: '331', creditAccount: '6422', amount: '90', currency: 'VND', memo: 'Base' },
      { debitAccount: '331', creditAccount: null, amount: '10', currency: 'VND', memo: 'Base' },
    ]);
  });

  it('prints a foreign-currency cash payment with FX gain without fabricating a receipt line', () => {
    const rows: JournalLineForPrint[] = [
      { account_code: '331', debit: '2450000', credit: '0', memo: 'Pay supplier' },
      { account_code: '515', debit: '0', credit: '49000', memo: 'FX gain' },
      { account_code: '1121', debit: '0', credit: '2401000', memo: 'Bank' },
    ];
    const lines = buildVoucherPrintLinesFromJournal(rows, 'VND');

    expect(lines.some((l) => l.debitAccount === '1121')).toBe(false);
    expect(lines.every((l) => l.debitAccount === '331' && l.creditAccount !== null)).toBe(true);
    expect(sum(lines.map((l) => l.amount)).toString()).toBe('2450000');
    expect(lines.find((l) => l.creditAccount === '1121')?.amount).toBe('2401000');
    expect(lines.find((l) => l.creditAccount === '515')?.memo).toBe('FX gain');
    assertExactAccountTotals(rows, lines);
  });

  it('prints a foreign-currency cash payment with FX loss 635 without fabricating a receipt line', () => {
    const rows: JournalLineForPrint[] = [
      { account_code: '331', debit: '2450000', credit: '0', memo: 'Pay supplier' },
      { account_code: '635', debit: '49000', credit: '0', memo: 'FX loss' },
      { account_code: '1121', debit: '0', credit: '2499000', memo: 'Bank' },
    ];
    const lines = buildVoucherPrintLinesFromJournal(rows, 'VND');

    expect(lines.some((l) => l.debitAccount === '1121')).toBe(false);
    expect(lines.every((l) => l.creditAccount === '1121' && l.debitAccount !== null)).toBe(true);
    expect(lines).toEqual([
      { debitAccount: '331', creditAccount: '1121', amount: '2450000', currency: 'VND', memo: 'Pay supplier' },
      { debitAccount: '635', creditAccount: '1121', amount: '49000', currency: 'VND', memo: 'FX loss' },
    ]);
    expect(sum(lines.map((l) => l.amount)).toString()).toBe('2499000');
    assertExactAccountTotals(rows, lines);
  });

  it('pairs FX gain 515 against payable 331 instead of unrelated VND expense lines on multi-line vouchers', () => {
    const rows: JournalLineForPrint[] = [
      { account_code: '6422', debit: '500000', credit: '0', memo: 'VND office expense' },
      { account_code: '331', debit: '2450000', credit: '0', memo: 'Pay USD supplier' },
      { account_code: '515', debit: '0', credit: '49000', memo: 'Lãi chênh lệch tỷ giá HĐ 1C26T/001' },
      { account_code: '1121', debit: '0', credit: '2901000', memo: 'Bank payment' },
    ];
    const lines = buildVoucherPrintLinesFromJournal(rows, 'VND');

    expect(lines).toEqual([
      { debitAccount: '6422', creditAccount: '1121', amount: '500000', currency: 'VND', memo: 'VND office expense' },
      { debitAccount: '331', creditAccount: '1121', amount: '2401000', currency: 'VND', memo: 'Pay USD supplier' },
      { debitAccount: '331', creditAccount: '515', amount: '49000', currency: 'VND', memo: 'Lãi chênh lệch tỷ giá HĐ 1C26T/001' },
    ]);
    assertExactAccountTotals(rows, lines);
  });

  it('pairs FX loss 635 against receivable 131 instead of unrelated VND revenue lines on multi-line vouchers', () => {
    const rows: JournalLineForPrint[] = [
      { account_code: '1121', debit: '3000000', credit: '0', memo: 'Bank receipt' },
      { account_code: '131', debit: '0', credit: '2450000', memo: 'Collect USD customer' },
      { account_code: '635', debit: '50000', credit: '0', memo: 'Lỗ chênh lệch tỷ giá HĐ 1C26T/002' },
      { account_code: '5111', debit: '0', credit: '600000', memo: 'VND service revenue' },
    ];
    const lines = buildVoucherPrintLinesFromJournal(rows, 'VND');

    expect(lines).toEqual([
      { debitAccount: '1121', creditAccount: '131', amount: '2400000', currency: 'VND', memo: 'Collect USD customer' },
      { debitAccount: '1121', creditAccount: '5111', amount: '600000', currency: 'VND', memo: 'VND service revenue' },
      { debitAccount: '635', creditAccount: '131', amount: '50000', currency: 'VND', memo: 'Lỗ chênh lệch tỷ giá HĐ 1C26T/002' },
    ]);
    assertExactAccountTotals(rows, lines);
  });
});
