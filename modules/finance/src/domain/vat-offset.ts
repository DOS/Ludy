// SPDX-License-Identifier: AGPL-3.0-only
// The period-end offset of the input VAT against the output VAT (#6766 step 2), as pure functions. At the end of a VAT period the input VAT the return deducts is set against the output VAT payable: Dr 3331 / Cr 133,
// for the smaller of the two balances, so what is left on one account is what the return says is still to pay or still to carry.
// The balances are each account's own through the period's last day, as the trial balance reads them (every entry and reversal). Only a balance on its normal side counts: 133 on the debit side (1331 goods and services,
// 1332 fixed assets, 133 itself), 3331 on the credit side (3331 and 33311, the output VAT; never 33312, the VAT on imported goods, which is paid on its own). The credit lines are spread over the input accounts in
// the order 1331, 1332, 133 and the debit lines over the output accounts in the order 3331, 33311, each up to its own balance, so no account is taken below zero. (decimal.js says a zero is positive, so every test
// of "above zero" here is greaterThan(0), never isPositive().)
import { money, toMoney, type Money } from '@ludy/l10n-vn';

export const VAT_OFFSET_INPUT_ACCOUNTS = ['1331', '1332', '133'] as const;
export const VAT_OFFSET_OUTPUT_ACCOUNTS = ['3331', '33311'] as const;
export const VAT_OFFSET_ACCOUNTS: readonly string[] = [...VAT_OFFSET_INPUT_ACCOUNTS, ...VAT_OFFSET_OUTPUT_ACCOUNTS];

export interface VatOffsetBalance {
  accountCode: string;
  debit: string;
  credit: string;
}

export interface VatOffsetLine {
  account: string;
  debit: Money;
  credit: Money;
}

export interface VatOffsetExpected {
  period: string;
  date: string;
  lines: readonly VatOffsetLine[];
  total: Money;
}

// A period as finance.vat.period names it: a month or a quarter of 2000 to 2100 (VAT_PERIOD_PATTERN), so a key with a month 13 or a year 1999 is no key.
const VAT_OFFSET_KEY = /\[vat-offset:((?:20\d{2}|2100)-(?:0[1-9]|1[0-2]|Q[1-4]))\]/;

export const VAT_OFFSET_KEY_PREFIX = '[vat-offset:';
export const vatOffsetKey = (period: string): string => `${VAT_OFFSET_KEY_PREFIX}${period}]`;

export function parseVatOffsetKey(description: string): string | null {
  return VAT_OFFSET_KEY.exec(description)?.[1] ?? null;
}

export const vatOffsetDescription = (period: string): string => `Bù trừ thuế GTGT đầu vào với thuế GTGT đầu ra kỳ ${period} ${vatOffsetKey(period)}`;

// What each account holds on its normal side (zero when it holds none or sits on the other side).
function available(balances: readonly VatOffsetBalance[], accounts: readonly string[], side: 'debit' | 'credit') {
  return accounts.map((account) => {
    const rows = balances.filter((b) => b.accountCode === account);
    const debit = rows.reduce((sum, b) => sum.plus(money(b.debit)), money('0'));
    const credit = rows.reduce((sum, b) => sum.plus(money(b.credit)), money('0'));
    const net = side === 'debit' ? debit.minus(credit) : credit.minus(debit);
    return { account, amount: net.greaterThan(0) ? net : money('0') };
  });
}

// Takes `amount` from the accounts in order, each up to what it holds; lines with nothing taken are left out.
function take(accounts: ReadonlyArray<{ account: string; amount: ReturnType<typeof money> }>, amount: ReturnType<typeof money>) {
  let left = amount;
  const taken: Array<{ account: string; amount: Money }> = [];
  for (const a of accounts) {
    if (!left.greaterThan(0)) break;
    const part = a.amount.lessThan(left) ? a.amount : left;
    if (part.greaterThan(0)) taken.push({ account: a.account, amount: toMoney(part) });
    left = left.minus(part);
  }
  return taken;
}

// The offset lines of the balances at a period's last day: debits on the output accounts, then credits on the input accounts. Empty when either side holds nothing (nothing to offset).
export function vatOffsetLines(balances: readonly VatOffsetBalance[]): VatOffsetLine[] {
  const input = available(balances, VAT_OFFSET_INPUT_ACCOUNTS, 'debit');
  const output = available(balances, VAT_OFFSET_OUTPUT_ACCOUNTS, 'credit');
  const inputTotal = input.reduce((sum, a) => sum.plus(a.amount), money('0'));
  const outputTotal = output.reduce((sum, a) => sum.plus(a.amount), money('0'));
  const amount = inputTotal.lessThan(outputTotal) ? inputTotal : outputTotal;
  if (!amount.greaterThan(0)) return [];
  return [
    ...take(output, amount).map((t) => ({ account: t.account, debit: t.amount, credit: '0' })),
    ...take(input, amount).map((t) => ({ account: t.account, debit: '0', credit: t.amount })),
  ];
}

// Whether a stored voucher is exactly the offset the books call for now: same date, description, total and lines in order, no party.
export function isVatOffsetVoucher(
  voucher: { date: string; description: string; total: string; lines: ReadonlyArray<{ account: string; debit: string; credit: string; party: unknown }> },
  expected: VatOffsetExpected,
): boolean {
  if (voucher.date !== expected.date || voucher.description !== vatOffsetDescription(expected.period) || voucher.total !== expected.total) return false;
  if (voucher.lines.length !== expected.lines.length) return false;
  return expected.lines.every((l, i) => {
    const v = voucher.lines[i];
    return v?.account === l.account && v.debit === l.debit && v.credit === l.credit && v.party === null;
  });
}
