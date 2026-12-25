// SPDX-License-Identifier: AGPL-3.0-only
// Pure KPI summary and unregistered-line counters for fixed assets (VN TK 211/213, Global 1500/1600) and prepaid costs (VN TK 242, Global 1300) (#8105, #12442).
// All monetary totals use decimal.js via @ludy/l10n-vn; zero JS float arithmetic.
import { Decimal, money, type Money } from '@ludy/l10n-vn';
import { firstOfMonth, monthAmount, type ScheduledAsset } from './depreciation.ts';
import { canonical, minorUnits } from './money.ts';

export type FixedAssetFilterKind = 'all' | 'fixed_asset' | 'prepaid';

export interface FixedAssetSummaryItem {
  kind: 'fixed_asset' | 'prepaid_cost';
  cost: Money;
  posted: Money;
  remaining: Money;
  startMonth: string;
  months: number;
  ended?: { month: string } | null | undefined;
  endedMonth?: string | null | undefined;
  broughtForward?: { amount: Money; months: number } | null | undefined;
  broughtForwardAmount?: Money | undefined;
  broughtForwardMonths?: number | undefined;
}

export interface FixedAssetSummary {
  count: number;
  activeCount: number;
  endedCount: number;
  totalCost: Money;
  totalPosted: Money;
  totalRemaining: Money;
  estimatedMonthlyCharge: Money;
}

export interface UnregisteredAssetCountLine {
  account: string;
}

export interface UnregisteredAssetKindCounts {
  total: number;
  fixedAssetCount: number;
  prepaidCount: number;
}

function matchesFilter(kind: 'fixed_asset' | 'prepaid_cost', filterKind: FixedAssetFilterKind): boolean {
  if (filterKind === 'all') return true;
  if (filterKind === 'fixed_asset') return kind === 'fixed_asset';
  return kind === 'prepaid_cost';
}

function resolveEndedMonth(asset: FixedAssetSummaryItem): string | null {
  if (asset.endedMonth !== undefined) return asset.endedMonth;
  if (asset.ended !== undefined) return asset.ended ? asset.ended.month : null;
  return null;
}

function estimateMonthlyCharge(
  asset: FixedAssetSummaryItem,
  referenceMonth?: string,
  bookCurrency = 'VND',
): InstanceType<typeof Decimal> {
  if (resolveEndedMonth(asset) !== null) return money('0');
  const remaining = money(asset.remaining);
  if (remaining.lessThanOrEqualTo(0) || asset.months <= 0) return money('0');

  const broughtForwardAmount = asset.broughtForwardAmount ?? asset.broughtForward?.amount;
  const broughtForwardMonths = asset.broughtForwardMonths ?? asset.broughtForward?.months;

  if (referenceMonth !== undefined) {
    const scheduled: ScheduledAsset = {
      cost: asset.cost,
      startMonth: firstOfMonth(asset.startMonth),
      months: asset.months,
      endedMonth: null,
      ...(broughtForwardAmount !== undefined ? { broughtForwardAmount } : {}),
      ...(broughtForwardMonths !== undefined ? { broughtForwardMonths } : {}),
    };
    const scheduledCharge = money(monthAmount(scheduled, firstOfMonth(referenceMonth), bookCurrency));
    return scheduledCharge.greaterThan(remaining) ? remaining : scheduledCharge;
  }

  const used = broughtForwardMonths ?? 0;
  const left = asset.months - used;
  if (left <= 0) return money('0');
  const toSpread = money(asset.cost).minus(money(broughtForwardAmount ?? '0'));
  if (toSpread.lessThanOrEqualTo(0)) return money('0');
  const scale = minorUnits(bookCurrency.trim().toUpperCase());
  const monthly = toSpread.dividedBy(left).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
  return monthly.greaterThan(remaining) ? remaining : monthly;
}

// Totals for the register (all, fixed assets only, or prepaid tools only). Ended and fully depreciated assets still
// contribute to cost/posted/remaining totals, while estimatedMonthlyCharge includes only active assets with remaining > 0.
export function summarizeFixedAssets(
  assets: readonly FixedAssetSummaryItem[],
  filterKind: FixedAssetFilterKind = 'all',
  referenceMonth?: string,
  bookCurrency = 'VND',
): FixedAssetSummary {
  let count = 0;
  let activeCount = 0;
  let endedCount = 0;
  let totalCost: InstanceType<typeof Decimal> = money('0');
  let totalPosted: InstanceType<typeof Decimal> = money('0');
  let totalRemaining: InstanceType<typeof Decimal> = money('0');
  let estimatedMonthlyCharge: InstanceType<typeof Decimal> = money('0');

  for (const asset of assets) {
    if (!matchesFilter(asset.kind, filterKind)) continue;
    count += 1;
    if (resolveEndedMonth(asset) !== null) {
      endedCount += 1;
    } else {
      activeCount += 1;
    }
    totalCost = totalCost.plus(money(asset.cost));
    totalPosted = totalPosted.plus(money(asset.posted));
    totalRemaining = totalRemaining.plus(money(asset.remaining));
    estimatedMonthlyCharge = estimatedMonthlyCharge.plus(estimateMonthlyCharge(asset, referenceMonth, bookCurrency));
  }

  return {
    count,
    activeCount,
    endedCount,
    totalCost: canonical(totalCost),
    totalPosted: canonical(totalPosted),
    totalRemaining: canonical(totalRemaining),
    estimatedMonthlyCharge: canonical(estimatedMonthlyCharge),
  };
}

// Splits unregistered purchase lines into fixed assets (VN TK 211/213, Global 1500/1600) vs prepaid costs (VN TK 242, Global 1300).
export function countUnregisteredByKind(lines: readonly UnregisteredAssetCountLine[]): UnregisteredAssetKindCounts {
  let fixedAssetCount = 0;
  let prepaidCount = 0;
  for (const line of lines) {
    const account = line.account.trim();
    if (account.startsWith('242') || account.startsWith('1300')) {
      prepaidCount += 1;
    } else if (
      account.startsWith('211') ||
      account.startsWith('213') ||
      account.startsWith('1500') ||
      account.startsWith('1600')
    ) {
      fixedAssetCount += 1;
    }
  }
  return {
    total: lines.length,
    fixedAssetCount,
    prepaidCount,
  };
}
