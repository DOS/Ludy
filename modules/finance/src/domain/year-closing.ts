// Year-end closing entries (issue #889), kết chuyển, as pure functions. TT133 closes the year through 911 (Xác định
// kết quả kinh doanh): the revenue and income accounts (classes 5 and 7) and the cost and expense accounts (classes 6
// and 8) are moved to 911, so each of them is zero, and 911's balance, the year's result, is moved to 4212 (Lợi nhuận
// sau thuế chưa phân phối năm nay): a profit credits 4212, a loss debits it.
//
// The balances are each account's own, through the year's last day, so a year that an earlier year left unclosed is
// closed too. One line per account (a sub-account is closed on its own line), in account order: first the revenue
// side and its 911 credit, then the 911 debit and the cost side, then the result. Each line is on one side, as a
// general journal voucher's lines are.
import { isInternationalRegime, type AccountingRegime } from '@ludy/kernel-contract';
import { money, toMoney, type Money } from '@ludy/l10n-vn';
import { accountFor } from './account-map.ts';
import { CLOSING_ACCOUNT } from './tt133-reports.ts';

export const PRIOR_RETAINED_EARNINGS_ACCOUNT = '4211';
export const RETAINED_EARNINGS_ACCOUNT = '4212';

export interface AccountBalance {
  accountCode: string;
  debit: string;
  credit: string;
}

export interface ClosingLine {
  account: string;
  debit: Money;
  credit: Money;
}

// The accounts closed to P&L summary (911 for Vietnam: classes 5 to 8; 8900 for international: classes 4 to 8 excluding 8900).
export const isResultAccount = (code: string, regime?: AccountingRegime): boolean => {
  if (regime && isInternationalRegime(regime)) {
    return /^[4-8]/.test(code) && !code.startsWith(accountFor(regime, 'pnl_summary'));
  }
  return /^[5-8]/.test(code);
};

export function closingLines(balances: readonly AccountBalance[], regime?: AccountingRegime): ClosingLine[] {
  const intl = regime !== undefined && isInternationalRegime(regime);
  const closingAccount = intl ? accountFor(regime, 'pnl_summary') : CLOSING_ACCOUNT;
  const retainedAccount = intl ? accountFor(regime, 'current_year_earnings') : RETAINED_EARNINGS_ACCOUNT;
  const zero = money('0');
  const revenue: ClosingLine[] = [];
  const costs: ClosingLine[] = [];
  let toClosing = zero;
  let fromClosing = zero;
  // P&L summary account's own balance before closing (normally zero), which the result line also clears.
  let closingBefore = zero;
  for (const b of [...balances].sort((x, y) => (x.accountCode < y.accountCode ? -1 : x.accountCode > y.accountCode ? 1 : 0))) {
    const net = money(b.debit).minus(money(b.credit));
    if (b.accountCode.startsWith(closingAccount)) {
      closingBefore = closingBefore.plus(net);
      continue;
    }
    if (!isResultAccount(b.accountCode, regime) || net.isZero()) continue;
    if (net.isNegative()) {
      // A credit balance (revenue, income): debit the account, credit P&L summary.
      revenue.push({ account: b.accountCode, debit: toMoney(net.negated()), credit: '0' });
      toClosing = toClosing.plus(net.negated());
    } else {
      // A debit balance (cost, expense): credit the account, debit P&L summary.
      costs.push({ account: b.accountCode, debit: '0', credit: toMoney(net) });
      fromClosing = fromClosing.plus(net);
    }
  }
  const lines: ClosingLine[] = [...revenue];
  if (!toClosing.isZero()) lines.push({ account: closingAccount, debit: '0', credit: toMoney(toClosing) });
  if (!fromClosing.isZero()) lines.push({ account: closingAccount, debit: toMoney(fromClosing), credit: '0' });
  lines.push(...costs);
  // P&L summary after transfers: a credit balance is the year's profit, a debit balance its loss.
  const result = closingBefore.plus(fromClosing).minus(toClosing);
  if (result.isNegative()) {
    lines.push({ account: closingAccount, debit: toMoney(result.negated()), credit: '0' });
    lines.push({ account: retainedAccount, debit: '0', credit: toMoney(result.negated()) });
  } else if (!result.isZero()) {
    lines.push({ account: retainedAccount, debit: toMoney(result), credit: '0' });
    lines.push({ account: closingAccount, debit: '0', credit: toMoney(result) });
  }
  return lines;
}

// The year's result as closed: positive for a profit, negative for a loss.
export function closingResult(lines: readonly ClosingLine[], regime?: AccountingRegime): Money {
  const retainedAccount = regime && isInternationalRegime(regime) ? accountFor(regime, 'current_year_earnings') : RETAINED_EARNINGS_ACCOUNT;
  const credit = lines.filter((l) => l.account === retainedAccount).reduce((t, l) => t.plus(money(l.credit)).minus(money(l.debit)), money('0'));
  return toMoney(credit);
}

export const closingDescription = (year: number) => `Kết chuyển xác định kết quả kinh doanh năm ${year}`;

// Carry-forward of last year's retained earnings at the start of the new fiscal year (#6765, #11702):
// - Vietnam (TT133 / TT99): 4212 -> 4211 (Circular 200/2014/TT-BTC Art. 74, Circular 133/2016/TT-BTC, Circular 99/2025/TT-BTC).
// - International (US GAAP / UK GAAP / IFRS for SMEs): 3200 (Current Year Earnings) -> 3100 (Retained Earnings).
// - Profit (credit balance > 0 on current): Dr current / Cr prior for that exact decimal amount.
// - Loss (debit balance > 0 on current): Dr prior / Cr current for that exact decimal amount.
// - Zero balance: empty array (nothing to carry).
export function carryResultAccounts(regime?: AccountingRegime): { current: string; prior: string } {
  if (regime !== undefined && isInternationalRegime(regime)) {
    return {
      current: accountFor(regime, 'current_year_earnings'),
      prior: accountFor(regime, 'retained_earnings'),
    };
  }
  return {
    current: RETAINED_EARNINGS_ACCOUNT,
    prior: PRIOR_RETAINED_EARNINGS_ACCOUNT,
  };
}

const CARRY_RESULT_KEY = /\[carry-(?:4212|3200):(\d{4})\]/;

export const carryResultKey = (year: number, regime?: AccountingRegime): string => {
  const { current } = carryResultAccounts(regime);
  return `[carry-${current}:${year}]`;
};

export function parseCarryResultKey(description: string): number | null {
  const m = CARRY_RESULT_KEY.exec(description);
  return m ? Number(m[1]) : null;
}

export const carryResultDescription = (year: number, regime?: AccountingRegime): string => {
  const { prior } = carryResultAccounts(regime);
  if (regime !== undefined && isInternationalRegime(regime)) {
    return `Carry forward current year earnings for ${year} to ${prior} ${carryResultKey(year, regime)}`;
  }
  return `Kết chuyển lợi nhuận chưa phân phối năm ${year} sang ${prior} ${carryResultKey(year, regime)}`;
};

export function carryResultLines(balance: { debit: string; credit: string }, regime?: AccountingRegime): ClosingLine[] {
  const { current, prior } = carryResultAccounts(regime);
  const netCredit = money(balance.credit).minus(money(balance.debit));
  if (netCredit.isZero()) return [];
  if (netCredit.isPositive()) {
    const amount = toMoney(netCredit);
    return [
      { account: current, debit: amount, credit: '0' },
      { account: prior, debit: '0', credit: amount },
    ];
  }
  const amount = toMoney(netCredit.negated());
  return [
    { account: prior, debit: amount, credit: '0' },
    { account: current, debit: '0', credit: amount },
  ];
}

export interface CarryResultExpected {
  year: number;
  date: string;
  lines: readonly ClosingLine[];
  total: Money;
  regime?: AccountingRegime;
}

export function isCarryResultVoucher(
  voucher: { date: string; description: string; total: string; lines: ReadonlyArray<{ account: string; debit: string; credit: string; party: unknown }> },
  expected: CarryResultExpected,
): boolean {
  if (voucher.date !== expected.date || voucher.description !== carryResultDescription(expected.year, expected.regime) || voucher.total !== expected.total) return false;
  if (voucher.lines.length !== expected.lines.length) return false;
  return expected.lines.every((l, i) => {
    const v = voucher.lines[i];
    return v?.account === l.account && v.debit === l.debit && v.credit === l.credit && v.party === null;
  });
}
