// Monthly depreciation of fixed assets and allocation of prepaid costs (#919), straight line: each month of use takes
// the cost divided by the months, rounded down to whole dong, and the last month takes what is left, so the schedule
// adds up to the cost exactly. A month counts from the start month for the months of use, and not after the month an
// asset was stopped or disposed of (that month still counts). Sources (TT133, Articles 35 and 36 for 211 and 214;
// Article 33 for 242): straight-line depreciation by month from the month of use; the useful life comes from the
// accountant, within the bands of Circular 45/2013/TT-BTC. An asset carried in with the opening balances (#6763) keeps its true cost and start month and
// brings forward what was depreciated: see monthAmount. Spreading the book value left (cost less accumulated depreciation) over the months left is the usual way to carry a schedule on; the primary text
// (Circular 45/2013/TT-BTC with its amendments, and the TT99 equivalent) could not be read on 2026-12-06 (vbpl.vn and thuvienphapluat.vn refused the cloud network), so no article is cited here and the point is
// on #61 for the accountant. It is a safe default: the schedule adds up to the cost exactly, and a different split changes only the monthly amount, never the total.
import { Decimal, money, type DecimalValue, type Money } from '@ludy/l10n-vn';
import { canonical, minorUnits } from './money.ts';

export interface ScheduledAsset {
  cost: Money;
  startMonth: string;
  months: number;
  endedMonth: string | null;
  // What the opening entry carried for the asset (#6763): the accumulated depreciation, and the months of use it covers from the start month. Absent or 0 for an asset bought after the books began.
  broughtForwardAmount?: Money;
  broughtForwardMonths?: number;
}

// 'YYYY-MM-01' of a 'YYYY-MM-DD' or 'YYYY-MM' text.
export function firstOfMonth(value: string): string {
  return `${value.slice(0, 7)}-01`;
}

// Whole months from a to b (both first days of a month): 0 for the same month, negative when b is before a.
export function monthsBetween(a: string, b: string): number {
  const [ay, am] = a.split('-').map(Number) as [number, number];
  const [by, bm] = b.split('-').map(Number) as [number, number];
  return (by - ay) * 12 + (bm - am);
}

export function addMonths(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const index = y * 12 + (m - 1) + n;
  return `${String(Math.floor(index / 12)).padStart(4, '0')}-${String((index % 12) + 1).padStart(2, '0')}-01`;
}

// The last month of the schedule as planned (before any early end).
export function lastMonth(asset: Pick<ScheduledAsset, 'startMonth' | 'months'>): string {
  return addMonths(asset.startMonth, asset.months - 1);
}

function regular(amount: Money, months: number, scale = 0): DecimalValue {
  return money(amount).dividedBy(months).toDecimalPlaces(scale, Decimal.ROUND_DOWN);
}

// The months of use behind the books' start, which the schedule skips (0 for an asset with nothing brought forward).
export const broughtMonths = (asset: Pick<ScheduledAsset, 'broughtForwardMonths'>): number => asset.broughtForwardMonths ?? 0;

// The first month the schedule posts in Ludy: the month after the brought-forward ones, the start month when there are none.
export const firstScheduledMonth = (asset: Pick<ScheduledAsset, 'startMonth' | 'broughtForwardMonths'>): string => addMonths(asset.startMonth, broughtMonths(asset));

// The amount of the asset for a month, or '0' outside its schedule. With a brought-forward amount (an asset carried in with the opening balances, #6763) the months already used are skipped and the cost less
// what was depreciated is spread over the months left, the last one taking the remainder: the schedule still adds up to the cost exactly (brought forward plus every month posted).
export function monthAmount(asset: ScheduledAsset, month: string, bookCurrency = 'VND'): Money {
  const index = monthsBetween(asset.startMonth, month);
  const used = broughtMonths(asset);
  if (index < used || index >= asset.months) return '0';
  if (asset.endedMonth !== null && month > asset.endedMonth) return '0';
  const left = asset.months - used;
  const toSpread = money(asset.cost).minus(money(asset.broughtForwardAmount ?? '0'));
  const scale = minorUnits(bookCurrency.trim().toUpperCase());
  const base = regular(canonical(toSpread), left, scale);
  if (index < asset.months - 1) return canonical(base);
  return canonical(toSpread.minus(base.times(left - 1)));
}

// What the asset is still worth in the books: its cost less what was posted for it.
export function remainingValue(cost: Money, posted: readonly Money[]): Money {
  return canonical(posted.reduce((acc, p) => acc.minus(money(p)), money(cost)));
}
