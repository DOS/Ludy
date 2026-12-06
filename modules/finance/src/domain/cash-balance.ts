// SPDX-License-Identifier: AGPL-3.0-only
// Cash on hand below zero (#6769, "am quy"), as pure functions. Real cash cannot be negative: a cash payment entered before the receipt that funded it, or a loan or capital from the owner that was never recorded,
// leaves the cash book (111) with a negative balance on some day, which an inspector reads as revenue or a loan that was never recorded. Each 111 account (1111 dong, 1112 foreign currency, ...) is its own cash box, so
// each one's balance is judged on its own, per legal entity. The balance of a day is the running total of the account's debits less credits through the end of that day. Nothing here reads the database; the reads are in
// ../cash-balance.ts. A negative day is a warning and a count, never a refusal: the books are not changed and nothing is blocked.
import { money, type InvoiceCheck } from '@ludy/l10n-vn';
import { canonical } from './money.ts';
import { addDays } from './payment-reminder.ts';

// What one cash account moved on one day: debits less credits, a decimal string (positive: cash came in).
export interface DailyCash {
  account: string;
  // YYYY-MM-DD
  day: string;
  net: string;
}

const byDay = (a: Pick<DailyCash, 'day'>, b: Pick<DailyCash, 'day'>) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0);

// The calendar days of [from, last] (inclusive) on which some cash account ends the day below zero, ascending. A balance that stays negative from an earlier day counts on every day it lasts.
export function negativeCashDays(daily: readonly DailyCash[], from: string, last: string): string[] {
  const byAccount = new Map<string, DailyCash[]>();
  for (const row of daily) byAccount.set(row.account, [...(byAccount.get(row.account) ?? []), row]);
  const negative = new Set<string>();
  for (const rows of byAccount.values()) {
    const sorted = [...rows].sort(byDay);
    let balance = money(0);
    let next = 0;
    // What came before the first day asked for.
    while (next < sorted.length && (sorted[next] as DailyCash).day < from) balance = balance.plus(money((sorted[next++] as DailyCash).net));
    for (let day = from; day <= last; day = addDays(day, 1)) {
      while (next < sorted.length && (sorted[next] as DailyCash).day <= day) balance = balance.plus(money((sorted[next++] as DailyCash).net));
      if (balance.lessThan(0)) negative.add(day);
    }
  }
  return [...negative].sort();
}

// The first day on or after `date` on which paying `amount` in cash from this account (dated `date`) leaves its balance below zero, with that balance (negative), or null when it never does. The days after `date`
// are the account's entries already in the books: a payment dated early takes the cash out of every later day too.
export function firstNegativeAfter(daily: readonly Pick<DailyCash, 'day' | 'net'>[], date: string, amount: string): { day: string; balance: string } | null {
  const sorted = [...daily].sort(byDay);
  const paid = money(amount);
  let balance = money(0);
  let next = 0;
  while (next < sorted.length && (sorted[next] as Pick<DailyCash, 'day'>).day <= date) balance = balance.plus(money((sorted[next++] as Pick<DailyCash, 'net'>).net));
  if (balance.minus(paid).lessThan(0)) return { day: date, balance: canonical(balance.minus(paid)) };
  while (next < sorted.length) {
    const day = (sorted[next] as Pick<DailyCash, 'day'>).day;
    while (next < sorted.length && (sorted[next] as Pick<DailyCash, 'day'>).day === day) balance = balance.plus(money((sorted[next++] as Pick<DailyCash, 'net'>).net));
    if (balance.minus(paid).lessThan(0)) return { day, balance: canonical(balance.minus(paid)) };
  }
  return null;
}

const label = (date: string) => `${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)}`;
const grouped = (value: string) => value.replace(/\B(?=(\d{3})+(?!\d))/g, '.');

// The warning on a cash payment that would take the account below zero: non-blocking. Its id is its own, not in the `anomaly` family: an anomaly flag makes the proposal approved one by one and is read by the pay run's
// cash check (payroll-payment.ts), and a warning about the cash book must do neither: a business that has not started keeping its cash book would otherwise lose bulk approval of every cash payment. It names the account,
// the first day and the shortfall, never a person.
export function negativeCashCheck(input: { account: string; day: string; balance: string }): InvoiceCheck {
  const short = canonical(money(input.balance).abs());
  return {
    id: 'cash_balance',
    status: 'warn',
    code: 'cash_balance.negative',
    message: `Cảnh báo: phiếu chi này làm quỹ tiền mặt ${input.account} âm ${grouped(short)} đồng từ ngày ${label(input.day)}; thường do phiếu thu ghi sau phiếu chi, hoặc vốn góp hay khoản vay của chủ chưa ghi. Hãy kiểm tra trước khi duyệt`,
    params: { account: input.account, date: input.day, amount: short },
  };
}
