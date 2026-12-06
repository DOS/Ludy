// SPDX-License-Identifier: AGPL-3.0-only
// The period-end offset of the input VAT against the output VAT (#6766 step 2), as pure functions. At the end of a VAT period the input VAT the return deducts is set against the output VAT payable: Dr 3331 / Cr 133,
// for the smaller of the two balances, so what is left on one account is what the return says is still to pay or still to carry.
// The balances are each account's own through the period's last day, as the trial balance reads them (every entry and reversal; a reversal of an offset counts with the offset it undoes, whatever its date). Only a
// balance on its normal side counts: the input accounts (133 and everything under it) on the debit side, the output accounts (3331 and everything under it, never 33312, the VAT on imported goods, which is paid on its
// own) on the credit side. The credit lines are spread over the input accounts and the debit lines over the output accounts in a fixed order, each up to its own balance, so no account is taken below zero. (decimal.js says a
// zero is positive, so every test of "above zero" here is greaterThan(0), never isPositive().)
import { money, toMoney, type Money } from '@ludy/l10n-vn';

// The accounts by prefix, as vat-ledger-tie.ts reads them, so an organisation's sub-account (13311, 1331.HN, 33311.X) is read with its parent: input VAT is 133 and everything under it; output VAT is 3331 and everything
// under it except 33312, the VAT on imported goods.
export const VAT_OFFSET_INPUT_PREFIX = '133';
export const VAT_OFFSET_OUTPUT_PREFIX = '3331';
export const VAT_OFFSET_IMPORT_PREFIX = '33312';

export const isVatOffsetInputAccount = (code: string): boolean => code.startsWith(VAT_OFFSET_INPUT_PREFIX);
export const isVatOffsetOutputAccount = (code: string): boolean => code.startsWith(VAT_OFFSET_OUTPUT_PREFIX) && !code.startsWith(VAT_OFFSET_IMPORT_PREFIX);

// A fixed order in which the offset takes from the accounts, so the same books always give the same voucher: the input side by code, with 133 itself last (the goods and services account 1331 and what is under it
// first, then 1332 and what is under it); the output side by code (3331 before what is under it).
function byCode(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
const inputOrder = (a: string, b: string): number => (a === VAT_OFFSET_INPUT_PREFIX ? 1 : b === VAT_OFFSET_INPUT_PREFIX ? -1 : byCode(a, b));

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

type Amount = ReturnType<typeof money>;

// What each account holds on its normal side (zero when it holds none or sits on the other side), in the order the offset takes from them.
function available(balances: readonly VatOffsetBalance[], side: 'debit' | 'credit') {
  const accounts = [...new Set(balances.map((b) => b.accountCode).filter(side === 'debit' ? isVatOffsetInputAccount : isVatOffsetOutputAccount))].sort(side === 'debit' ? inputOrder : byCode);
  return accounts.map((account) => {
    const rows = balances.filter((b) => b.accountCode === account);
    const debit = rows.reduce((sum, b) => sum.plus(money(b.debit)), money('0'));
    const credit = rows.reduce((sum, b) => sum.plus(money(b.credit)), money('0'));
    const net = side === 'debit' ? debit.minus(credit) : credit.minus(debit);
    return { account, amount: net.greaterThan(0) ? net : money('0') };
  });
}

// Takes `amount` from the accounts in order, each up to what it holds; lines with nothing taken are left out.
function take(accounts: ReadonlyArray<{ account: string; amount: Amount }>, amount: Amount) {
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

export interface VatOffsetPlan {
  lines: VatOffsetLine[];
  // What is offset: the smaller of the two sides, 0 when either holds nothing.
  amount: Money;
  // What 133 holds on its debit side, and what it holds after the offset (the figure the filed return's [43] is set beside).
  inputBalance: Money;
  inputAfter: Money;
  outputBalance: Money;
}

// The offset of the balances at a period's last day: debits on the output accounts, then credits on the input accounts. No lines when either side holds nothing (nothing to offset).
export function vatOffsetPlan(balances: readonly VatOffsetBalance[]): VatOffsetPlan {
  const input = available(balances, 'debit');
  const output = available(balances, 'credit');
  const inputTotal = input.reduce((sum, a) => sum.plus(a.amount), money('0'));
  const outputTotal = output.reduce((sum, a) => sum.plus(a.amount), money('0'));
  const amount = inputTotal.lessThan(outputTotal) ? inputTotal : outputTotal;
  const lines: VatOffsetLine[] = amount.greaterThan(0)
    ? [
        ...take(output, amount).map((t) => ({ account: t.account, debit: t.amount, credit: '0' })),
        ...take(input, amount).map((t) => ({ account: t.account, debit: '0', credit: t.amount })),
      ]
    : [];
  return { lines, amount: toMoney(amount.greaterThan(0) ? amount : money('0')), inputBalance: toMoney(inputTotal), inputAfter: toMoney(inputTotal.minus(amount.greaterThan(0) ? amount : money('0'))), outputBalance: toMoney(outputTotal) };
}

export const vatOffsetLines = (balances: readonly VatOffsetBalance[]): VatOffsetLine[] => vatOffsetPlan(balances).lines;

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
