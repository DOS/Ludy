// SPDX-License-Identifier: AGPL-3.0-only
// Opening stock on hand when the books begin (#6762), pure: computes each line's opening value (quantity * unitCost)
// and reconciles opening stock totals per stock account against the entity's opening balance entry (non-blocking).
// All arithmetic goes through decimal.js (@ludy/l10n-vn money()), never JS floating point numbers.
import type { StockOpeningAccountCheck } from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';

const plain = (value: { toFixed(): string }): string => {
  const text = value.toFixed();
  return text === '-0' ? '0' : text;
};

// Opening value of one item line: quantity * unitCost, rounded to 4 decimal places (matches stock_move.amount numeric(20, 4)).
export function openingLineValue(quantity: string, unitCost: string): string {
  return plain(money(quantity).times(money(unitCost)).toDecimalPlaces(4));
}

// Per-account reconciliation between opening stock value and the opening balance entry's net debit on stock accounts (15x).
// difference = stockValue - openingBalance. Non-blocking: returned for display only.
export function reconcileOpeningStock(
  stockByAccount: ReadonlyMap<string, string>,
  openingBalanceByAccount: ReadonlyMap<string, string>,
): StockOpeningAccountCheck[] {
  const accounts = [...new Set([...stockByAccount.keys(), ...openingBalanceByAccount.keys()])].sort();
  return accounts.map((accountCode) => {
    const stockValue = money(stockByAccount.get(accountCode) ?? '0');
    const openingBalance = money(openingBalanceByAccount.get(accountCode) ?? '0');
    const difference = stockValue.minus(openingBalance);
    return {
      accountCode,
      stockValue: plain(stockValue),
      openingBalance: plain(openingBalance),
      difference: plain(difference),
    };
  });
}
