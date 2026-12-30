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

export interface DailySpendWindow {
  from: string;
  to: string;
  syncedThrough?: string | null | undefined;
  settledThrough?: string | null | undefined;
  backfillFrom?: string | null | undefined;
}

const DAY_MS = 86_400_000;
const MAX_CALENDAR_DAYS = 450;

function addUtcDays(isoDay: string, delta: number): string {
  const ms = Date.parse(`${isoDay}T00:00:00Z`) + delta * DAY_MS;
  return new Date(ms).toISOString().slice(0, 10);
}

function prevMonthKey(monthKey: string): string {
  const [y, m] = monthKey.split('-').map(Number) as [number, number];
  const idx = y * 12 + (m - 1) - 1;
  return `${String(Math.floor(idx / 12)).padStart(4, '0')}-${String((idx % 12) + 1).padStart(2, '0')}`;
}

function fillCalendarDays(
  days: AdsSummary['days'],
  window?: DailySpendWindow,
): Array<{ day: string; spend: string; settled: boolean }> {
  if (!window) {
    return days.map((d) => ({ day: d.day, spend: d.spend, settled: d.settled }));
  }
  const start = window.backfillFrom && window.backfillFrom > window.from ? window.backfillFrom : window.from;
  const end = window.syncedThrough && window.syncedThrough < window.to ? window.syncedThrough : window.to;
  if (!start || !end || start > end) {
    return days.map((d) => ({ day: d.day, spend: d.spend, settled: d.settled }));
  }
  const span = Math.floor((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / DAY_MS) + 1;
  if (!Number.isFinite(span) || span <= 0 || span > MAX_CALENDAR_DAYS) {
    return days.map((d) => ({ day: d.day, spend: d.spend, settled: d.settled }));
  }
  const byDay = new Map(days.map((d) => [d.day, d] as const));
  const out: Array<{ day: string; spend: string; settled: boolean }> = [];
  const included = new Set<string>();
  for (let i = 0; i < span; i++) {
    const day = addUtcDays(start, i);
    included.add(day);
    const existing = byDay.get(day);
    if (existing) {
      out.push({ day, spend: existing.spend, settled: existing.settled });
    } else {
      const settled = Boolean(window.settledThrough && day <= window.settledThrough);
      out.push({ day, spend: '0', settled });
    }
  }
  // Preserve any stored rows outside [start, end] so totals, peaks, and averages never drop real data.
  let hasOutOfWindow = false;
  for (const d of days) {
    if (!included.has(d.day)) {
      out.push({ day: d.day, spend: d.spend, settled: d.settled });
      hasOutOfWindow = true;
    }
  }
  if (hasOutOfWindow) {
    out.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  }
  return out;
}

// Builds normalized daily spend bar data and summary statistics using Decimal arithmetic.
// Fills missing calendar dates within [max(from, backfillFrom), min(to, syncedThrough)] as zero-spend
// days when `window` is provided, because summary.days only returns stored rows (sparse).
// Returns null when there are no days to plot.
export function buildDailySpendChart(
  days: AdsSummary['days'],
  currency: string | null | undefined,
  window?: DailySpendWindow,
): DailySpendChartData | null {
  if (days.length === 0) return null;
  const series = fillCalendarDays(days, window);
  if (series.length === 0) return null;
  const places = currencyDecimals(currency);
  const zero = new Decimal(0);

  let total = zero;
  let max = zero;
  let peakIndex = 0;
  let unsettledCount = 0;

  const amounts = series.map((entry, index) => {
    const val = parseNonNegativeDecimal(entry.spend) ?? zero;
    total = total.plus(val);
    if (val.gt(max)) {
      max = val;
      peakIndex = index;
    }
    if (!entry.settled) unsettledCount += 1;
    return val;
  });

  const avg = total.div(series.length);
  const hasPositiveMax = max.gt(0);

  const bars: DailySpendBar[] = series.map((entry, index) => {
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

  const peak = series[peakIndex]!;
  const latest = series[series.length - 1]!;
  const avgLinePct =
    series.length > 1 && hasPositiveMax && avg.gt(0)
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
      spend: (amounts[series.length - 1] ?? zero).toDecimalPlaces(places, Decimal.ROUND_HALF_UP).toFixed(places),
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
export function flagTargetSearch(
  flag: AdsFlag,
  currentMonth?: string,
  keep?: Pick<AdsSearch, 'account' | 'range'>,
): AdsSearch {
  // CPR flags judge the 3 days ending on flag.day (yesterday), which can span a month boundary on the 1st/2nd.
  if (flag.kind === 'cpr') return { account: flag.adAccountId, range: 'last3Months' };
  if (flag.adAccountId) {
    if (flag.kind === 'pace') return { account: flag.adAccountId, range: 'thisMonth' };
    if (currentMonth) {
      const flagMonth = flag.day.slice(0, 7);
      if (flagMonth < prevMonthKey(currentMonth)) {
        return { account: flag.adAccountId, range: 'last3Months' };
      }
      if (flagMonth < currentMonth) {
        return { account: flag.adAccountId, range: 'lastMonth' };
      }
    }
    return { account: flag.adAccountId, range: 'thisMonth' };
  }
  return {
    ...(keep?.account ? { account: keep.account } : {}),
    ...(keep?.range ? { range: keep.range } : {}),
    settings: true,
    tab: 'running',
  };
}

export function weeklySpendDeltaTone(amount: string): 'neutral' | 'positive' | 'negative' {
  const trimmed = amount.trim();
  if (!DECIMAL_RE.test(trimmed)) return 'neutral';
  const val = new Decimal(trimmed);
  if (val.isZero()) return 'neutral';
  return val.isNegative() ? 'negative' : 'positive';
}
