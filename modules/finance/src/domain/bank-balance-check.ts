// SPDX-License-Identifier: AGPL-3.0-only
// Bank ledger vs statement balance comparison at month end (#6771), as pure functions:
// - compares a bank account's cumulative ledger balance (112*) at the last statement line's date
//   against that line's running_balance using decimal.js;
// - deterministically diagnoses the likely cause of a mismatch from the three cases:
//   (a) manual_voucher: hand-typed voucher on that 112 account without a linked bank_line_id/counter_bank_line_id,
//   (b) duplicate_import: potential duplicate imported lines (same date & amount with different references or ambiguous flag),
//   (c) missing_statement_page: gap in the statement's running balance chain;
// - summarizes mismatched accounts for the month-close checklist sub-line without posting anything.
import type { BankAccountBalanceCheck, BankBalanceCause } from '@ludy/kernel-contract';
import { Decimal, type Money } from '@ludy/l10n-vn';

export interface BankAccountBalanceInput {
  bankAccount: string;
  asOfDate: string;
  statementBalance: Money;
  ledgerBalance: Money;
  manualVoucherCount: number;
  duplicateLineCount: number;
  balanceBreakCount: number;
}

export interface DuplicateLineCandidate {
  date: string;
  amount: Money;
  reference: string | null;
  ambiguous: boolean;
}

export interface MonthBankBalanceMismatchSummary {
  count: number;
  difference: Money;
}

export function pickLikelyBalanceCause(signals: {
  manualVoucherCount: number;
  duplicateLineCount: number;
  balanceBreakCount: number;
}): BankBalanceCause {
  if (signals.manualVoucherCount > 0) return 'manual_voucher';
  if (signals.duplicateLineCount > 0) return 'duplicate_import';
  if (signals.balanceBreakCount > 0) return 'missing_statement_page';
  return 'unknown';
}

export function compareBankAccountBalance(input: BankAccountBalanceInput): BankAccountBalanceCheck {
  const statement = new Decimal(input.statementBalance);
  const ledger = new Decimal(input.ledgerBalance);
  const diff = ledger.minus(statement);
  const matched = diff.isZero();
  return {
    bankAccount: input.bankAccount,
    asOfDate: input.asOfDate,
    statementBalance: statement.toFixed(),
    ledgerBalance: ledger.toFixed(),
    difference: matched ? '0' : diff.toFixed(),
    matched,
    likelyCause: matched
      ? null
      : pickLikelyBalanceCause({
          manualVoucherCount: input.manualVoucherCount,
          duplicateLineCount: input.duplicateLineCount,
          balanceBreakCount: input.balanceBreakCount,
        }),
    manualVoucherCount: input.manualVoucherCount,
    duplicateLineCount: input.duplicateLineCount,
    balanceBreakCount: input.balanceBreakCount,
  };
}

// Counts extra lines in (date, amount) groups that either carry an ambiguous flag or hold more than one
// distinct bank reference (for example, the same transaction imported twice from two files with different refs).
export function countDuplicateLinePairs(lines: readonly DuplicateLineCandidate[]): number {
  const groups = new Map<string, DuplicateLineCandidate[]>();
  for (const line of lines) {
    const key = `${line.date}|${new Decimal(line.amount).toFixed()}`;
    const list = groups.get(key);
    if (list) list.push(line);
    else groups.set(key, [line]);
  }
  let count = 0;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const hasAmbiguous = group.some((l) => l.ambiguous);
    const distinctRefs = new Set(group.map((l) => l.reference ?? '')).size;
    if (hasAmbiguous || distinctRefs > 1) count += group.length - 1;
  }
  return count;
}

// Aggregates mismatched bank accounts for the month-close sub-line: count of mismatched accounts and the
// sum of their absolute differences (so opposite-sign mismatches on two accounts never cancel out to zero).
export function summarizeMonthBankBalanceMismatches(
  checks: readonly Pick<BankAccountBalanceCheck, 'matched' | 'difference'>[],
): MonthBankBalanceMismatchSummary | null {
  const mismatched = checks.filter((c) => !c.matched);
  if (mismatched.length === 0) return null;
  let totalAbsDiff = new Decimal(0);
  for (const item of mismatched) {
    totalAbsDiff = totalAbsDiff.plus(new Decimal(item.difference).abs());
  }
  return {
    count: mismatched.length,
    difference: totalAbsDiff.toFixed(),
  };
}
