// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for bank ledger vs statement balance comparison at month end (#6771).
import { describe, expect, it } from 'vitest';
import {
  compareBankAccountBalance,
  countDuplicateLinePairs,
  pickLikelyBalanceCause,
  summarizeMonthBankBalanceMismatches,
} from '../src/domain/bank-balance-check.ts';

describe('bank ledger vs statement balance comparison (#6771)', () => {
  it('marks an account as matched with zero difference and null cause when balances agree', () => {
    const result = compareBankAccountBalance({
      bankAccount: '1121.VCB',
      asOfDate: '2026-10-31',
      statementBalance: '125000000.00',
      ledgerBalance: '125000000',
      manualVoucherCount: 0,
      duplicateLineCount: 0,
      balanceBreakCount: 0,
    });
    expect(result).toEqual({
      bankAccount: '1121.VCB',
      asOfDate: '2026-10-31',
      statementBalance: '125000000',
      ledgerBalance: '125000000',
      difference: '0',
      matched: true,
      likelyCause: null,
      manualVoucherCount: 0,
      duplicateLineCount: 0,
      balanceBreakCount: 0,
    });
  });

  it('computes exact decimal differences without JS float drift and diagnoses manual_voucher first', () => {
    const result = compareBankAccountBalance({
      bankAccount: '1121.VCB',
      asOfDate: '2026-10-28',
      statementBalance: '100000000.10',
      ledgerBalance: '100000000.30',
      manualVoucherCount: 2,
      duplicateLineCount: 1,
      balanceBreakCount: 1,
    });
    expect(result.matched).toBe(false);
    expect(result.difference).toBe('0.2');
    expect(result.likelyCause).toBe('manual_voucher');
  });

  it('prioritizes manual_voucher > duplicate_import > missing_statement_page > unknown', () => {
    expect(pickLikelyBalanceCause({ manualVoucherCount: 1, duplicateLineCount: 2, balanceBreakCount: 3 })).toBe('manual_voucher');
    expect(pickLikelyBalanceCause({ manualVoucherCount: 0, duplicateLineCount: 1, balanceBreakCount: 2 })).toBe('duplicate_import');
    expect(pickLikelyBalanceCause({ manualVoucherCount: 0, duplicateLineCount: 0, balanceBreakCount: 1 })).toBe('missing_statement_page');
    expect(pickLikelyBalanceCause({ manualVoucherCount: 0, duplicateLineCount: 0, balanceBreakCount: 0 })).toBe('unknown');
  });

  it('counts duplicate line candidates with same date & amount and different references or ambiguous flag', () => {
    expect(
      countDuplicateLinePairs([
        { date: '2026-10-05', amount: '5000000', reference: 'REF-1', ambiguous: false },
        { date: '2026-10-05', amount: '5000000.00', reference: 'REF-2', ambiguous: false },
        { date: '2026-10-06', amount: '-1000000', reference: null, ambiguous: false },
        { date: '2026-10-06', amount: '-1000000', reference: null, ambiguous: true },
        // Distinct dates or amounts are never counted as duplicates.
        { date: '2026-10-07', amount: '5000000', reference: 'REF-3', ambiguous: false },
      ]),
    ).toBe(2);
  });

  it('summarizes month-close bank balance mismatches using sum of absolute differences', () => {
    expect(
      summarizeMonthBankBalanceMismatches([
        { matched: true, difference: '0' },
      ]),
    ).toBeNull();

    expect(
      summarizeMonthBankBalanceMismatches([
        { matched: false, difference: '5000000' },
        { matched: false, difference: '-5000000' },
        { matched: true, difference: '0' },
      ]),
    ).toEqual({
      count: 2,
      difference: '10000000',
    });
  });
});
