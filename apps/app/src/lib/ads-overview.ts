// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for the Ads overview screen (#13894): decimal-safe CTR, CPC, and ROAS KPI math,
// daily spend chart geometry, and alert-card routing metadata.
// All money and ratio math runs through @ludy/l10n-vn's Decimal (precision 40, ROUND_HALF_UP);
// only finished SVG percentage coordinates become plain JS numbers.
import type { AdsFlag, AdsMetric, AdsSummary } from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import type { AdsSearch } from './ads.ts';

const DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;

export interface AdsKpis {
  ctrPercent: string | null;
  cpc: string | null;
  roas: string | null;
}

export interface DailySpendBar {
  day: string;
  spend: string;
  heightPct: number;
  settled: boolean;
}

export interface DailySpendChartData {
  bars: DailySpendBar[];
  totalSpend: string;
  maxSpend: string;
  avgSpend: string;
  avgLinePct: number | null;
  peakDay: { day: string; spend: string };
  latestDay: { day: string; spend: string; settled: boolean };
  unsettledCount: number;
}

export function currencyDecimals(currency: string | null | undefined): number {
  if (!currency) return 2;
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
}

function parseNonNegativeDecimal(value: string | number | null | undefined): DecimalValue | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null;
    return new Decimal(value);
  }
  const trimmed = value.trim();
  if (!DECIMAL_RE.test(trimmed)) return null;
  const parsed = new Decimal(trimmed);
  return parsed.isNegative() ? null : parsed;
}

function clampPct(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(100, Number(value.toFixed(2)));
}

// Computes CTR (%), CPC (in account currency decimals), and ROAS (multiplier) safely with Decimal.
// Returns null for any metric whose denominator is zero, negative, missing, or invalid.
export function computeAdsKpis(
  metric: Pick<AdsMetric, 'spend' | 'impressions' | 'clicks'>,
  currency: string | null | undefined,
  revenue?: string | null | undefined,
): AdsKpis {
  const spend = parseNonNegativeDecimal(metric.spend);
  const impressions = parseNonNegativeDecimal(metric.impressions);
  const clicks = parseNonNegativeDecimal(metric.clicks);
  const rev = parseNonNegativeDecimal(revenue);
  const places = currencyDecimals(currency);

  const ctrPercent =
    impressions !== null && impressions.gt(0) && clicks !== null
      ? clicks.div(impressions).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2)
      : null;

  const cpc =
    spend !== null && clicks !== null && clicks.gt(0)
      ? spend.div(clicks).toDecimalPlaces(places, Decimal.ROUND_HALF_UP).toFixed(places)
      : null;

  const roas =
    rev !== null && spend !== null && spend.gt(0)
      ? rev.div(spend).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2)
      : null;

  return { ctrPercent, cpc, roas };
}

// Builds normalized daily spend bar data and summary statistics using Decimal arithmetic.
// Returns null when there are no days to plot.
export function buildDailySpendChart(
  days: AdsSummary['days'],
  currency: string | null | undefined,
): DailySpendChartData | null {
  if (days.length === 0) return null;
  const places = currencyDecimals(currency);
  const zero = new Decimal(0);

  let total = zero;
  let max = zero;
  let peakIndex = 0;
  let unsettledCount = 0;

  const amounts = days.map((entry, index) => {
    const val = parseNonNegativeDecimal(entry.spend) ?? zero;
    total = total.plus(val);
    if (val.gt(max)) {
      max = val;
      peakIndex = index;
    }
    if (!entry.settled) unsettledCount += 1;
    return val;
  });

  const avg = total.div(days.length);
  const hasPositiveMax = max.gt(0);

  const bars: DailySpendBar[] = days.map((entry, index) => {
    const val = amounts[index] ?? zero;
    const rawPct = hasPositiveMax && val.gt(0) ? val.div(max).times(100).toNumber() : 0;
    const heightPct = val.gt(0) && hasPositiveMax ? Math.max(2, clampPct(rawPct)) : 0;
    return {
      day: entry.day,
      spend: val.toDecimalPlaces(places, Decimal.ROUND_HALF_UP).toFixed(places),
      heightPct,
      settled: entry.settled,
    };
  });

  const peak = days[peakIndex]!;
  const latest = days[days.length - 1]!;
  const avgLinePct =
    days.length > 1 && hasPositiveMax && avg.gt(0)
      ? clampPct(avg.div(max).times(100).toNumber())
      : null;

  return {
    bars,
    totalSpend: total.toDecimalPlaces(places, Decimal.ROUND_HALF_UP).toFixed(places),
    maxSpend: max.toDecimalPlaces(places, Decimal.ROUND_HALF_UP).toFixed(places),
    avgSpend: avg.toDecimalPlaces(places, Decimal.ROUND_HALF_UP).toFixed(places),
    avgLinePct,
    peakDay: {
      day: peak.day,
      spend: (amounts[peakIndex] ?? zero).toDecimalPlaces(places, Decimal.ROUND_HALF_UP).toFixed(places),
    },
    latestDay: {
      day: latest.day,
      spend: (amounts[days.length - 1] ?? zero).toDecimalPlaces(places, Decimal.ROUND_HALF_UP).toFixed(places),
      settled: latest.settled,
    },
    unsettledCount,
  };
}

export function barRectGeometry(index: number, count: number, heightPct: number): { x: number; y: number; width: number; height: number } {
  const safeCount = Math.max(1, count);
  const step = 100 / safeCount;
  const fillRatio = safeCount <= 45 ? 0.72 : safeCount <= 120 ? 0.84 : 0.94;
  const width = Math.max(0.1, Number((step * fillRatio).toFixed(4)));
  const x = Number((index * step + (step - width) / 2).toFixed(4));
  const clampedHeight = clampPct(heightPct);
  const y = Number((100 - clampedHeight).toFixed(2));
  return { x, y, width, height: clampedHeight };
}

export type AdsFlagSeverity = 'warning' | 'destructive';

export function flagSeverity(flag: AdsFlag): AdsFlagSeverity {
  return flag.kind === 'day' ? 'destructive' : 'warning';
}

// Destination search params when jumping from an alert card straight to the relevant Ads view or cap settings.
export function flagTargetSearch(flag: AdsFlag, currentMonth?: string): AdsSearch {
  if (flag.kind === 'cpr') return { account: flag.adAccountId };
  if (flag.adAccountId) {
    if (flag.kind === 'pace') return { account: flag.adAccountId, range: 'thisMonth' };
    if (currentMonth && flag.day.slice(0, 7) < currentMonth) {
      return { account: flag.adAccountId, range: 'lastMonth' };
    }
    return { account: flag.adAccountId, range: 'thisMonth' };
  }
  return { settings: true };
}

export function weeklySpendDeltaTone(amount: string): 'neutral' | 'positive' | 'negative' {
  const trimmed = amount.trim();
  if (!DECIMAL_RE.test(trimmed)) return 'neutral';
  const val = new Decimal(trimmed);
  if (val.isZero()) return 'neutral';
  return val.isNegative() ? 'negative' : 'positive';
}
