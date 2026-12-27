// SPDX-License-Identifier: AGPL-3.0-only
// The year-end checklist's pure helpers: the years the picker offers, the year it opens on, and the order the card shows the items in. The states and the due dates come from the books and the tax
// calendar (finance.year_end); the coworker's order is only used when it is exactly the open items that can be done now, so a wrong answer can never hide or add an item.
import { YEAR_END_ITEMS, fiscalYearOfDate, vietnamToday, type YearEndItem, type YearEndKey } from '@ludy/kernel-contract';

// The items that count things (a number is shown); the others are a state.
export const COUNTED_ITEMS: readonly YearEndKey[] = ['balances', 'depreciation'];

// Vietnam-only statutory returns and e-invoice series hidden on Global orgs.
export const VN_ONLY_YEAR_END_KEYS: readonly YearEndKey[] = ['cit', 'pit', 'einvoice_series', 'household_return'];

// Year-end close items applicable on Global orgs.
export const GLOBAL_YEAR_END_KEYS: readonly YearEndKey[] = [
  'balances',
  'depreciation',
  'stock_count',
  'closing_entry',
  'result_carried',
  'months_locked',
  'statements',
];

// Vietnam statutory items that carry a Vietnam legal due-date basis line.
export const VN_YEAR_END_DUE_BASIS_KEYS = ['statements', 'cit', 'pit', 'household_return'] as const;
export type YearEndBasisKey = (typeof VN_YEAR_END_DUE_BASIS_KEYS)[number];

export function filterYearEndItems(
  items: readonly YearEndItem[],
  opts?: { isGlobal?: boolean },
): YearEndItem[] {
  if (!opts?.isGlobal) return [...items];
  return items.filter((item) => !VN_ONLY_YEAR_END_KEYS.includes(item.key));
}

export function yearEndBasisKey(
  key: YearEndKey,
  opts?: { isGlobal?: boolean },
): YearEndBasisKey | null {
  if (opts?.isGlobal) return null;
  return (VN_YEAR_END_DUE_BASIS_KEYS as readonly string[]).includes(key) ? (key as YearEndBasisKey) : null;
}

// The years the picker offers, newest first: the current fiscal year of `today` in Vietnam (the books' own clock, as the server's) and the 3 before it.
export function closeYears(today: Date, fiscalYearEndMonth = 12): number[] {
  const fy = fiscalYearOfDate(vietnamToday(today), fiscalYearEndMonth);
  return [fy, fy - 1, fy - 2, fy - 3];
}

// The fiscal year a year-end is normally for: the current fiscal year in its last three months (about to close), otherwise the previous fiscal year.
export function defaultCloseYear(today: Date, fiscalYearEndMonth = 12): number {
  const day = vietnamToday(today);
  const fy = fiscalYearOfDate(day, fiscalYearEndMonth);
  const month = Number(day.slice(5, 7));
  const fyMonth = ((month - fiscalYearEndMonth - 1 + 12) % 12) + 1;
  return fyMonth >= 10 ? fy : fy - 1;
}

// An item a person can do now: open and not waiting for the year to end.
export const isReady = (item: YearEndItem): boolean => item.state === 'open' && !item.waiting;

// The items as the card shows them: the ones to do now first, in the coworker's order when it is exactly their keys (else the fixed order), then the ones that wait for the year to end, then the
// done ones, then the ones that do not apply, each group in the fixed order.
export function orderYearEndItems(items: readonly YearEndItem[], order: readonly YearEndKey[]): YearEndItem[] {
  const fixed = YEAR_END_ITEMS.flatMap((key) => items.filter((item) => item.key === key));
  const ready = fixed.filter(isReady);
  const valid = order.length === ready.length && new Set(order).size === order.length && ready.every((item) => order.includes(item.key));
  const sorted = valid ? order.flatMap((key) => ready.filter((item) => item.key === key)) : ready;
  return [...sorted, ...fixed.filter((i) => i.state === 'open' && i.waiting), ...fixed.filter((i) => i.state === 'done'), ...fixed.filter((i) => i.state === 'na')];
}
