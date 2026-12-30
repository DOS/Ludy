// SPDX-License-Identifier: AGPL-3.0-only
// Pure UX helpers for Analytics (#13841): date range validation, URL search sync,
// decimal-safe period-over-period delta math, human-readable metric labels,
// multi-currency-safe series grouping, and SVG chart geometry.
import {
  ANALYTICS_SERIES_MAX_DAYS,
  vietnamToday,
  type AnalyticsAlertListView,
  type AnalyticsAlertView,
  type AnalyticsDailyMetricPoint,
  type AnalyticsKpiDelta,
} from '@ludy/kernel-contract';
import { Decimal, money, type DecimalValue } from '@ludy/l10n-vn';

export type AnalyticsTab = 'overview' | 'funnels' | 'sources' | 'saved_views';
export type AnalyticsWindowDays = 7 | 30 | 90;
export type AnalyticsRangePreset = AnalyticsWindowDays | 'custom';
export type AnalyticsViewMode = 'chart' | 'table';
export type AnalyticsChartKind = 'line' | 'bar';

export const ANALYTICS_WINDOW_OPTIONS: readonly AnalyticsWindowDays[] = [7, 30, 90];

export const KNOWN_METRIC_KEYS = [
  'revenue',
  'gross_revenue',
  'net_revenue',
  'mrr',
  'arr',
  'gmv',
  'profit',
  'gross_profit',
  'net_profit',
  'expenses',
  'cost',
  'cash',
  'ad_spend',
  'spend',
  'roas',
  'blended_roas',
  'cac',
  'ltv',
  'arpu',
  'aov',
  'orders',
  'order_count',
  'conversions',
  'conversion_rate',
  'sessions',
  'pageviews',
  'page_views',
  'visits',
  'clicks',
  'impressions',
  'ctr',
  'cpc',
  'cpm',
  'users',
  'new_users',
  'active_users',
  'dau',
  'wau',
  'mau',
  'signups',
  'leads',
  'deals',
  'open_deals',
  'won_deals',
  'churn',
  'churn_rate',
  'retention',
  'retention_d1',
  'retention_d7',
  'retention_d30',
  'refunds',
  'refund_amount',
  'bounce_rate',
  'email_opens',
  'email_clicks',
  'unsubscribes',
] as const;

export type KnownMetricKey = (typeof KNOWN_METRIC_KEYS)[number];

const KNOWN_METRIC_KEY_SET: ReadonlySet<string> = new Set<string>(KNOWN_METRIC_KEYS);

const NON_MONETARY_TOKENS = new Set<string>(['rate', 'pct', 'ratio', 'count', 'percent', 'percentage', 'margin']);

const CURRENCY_METRIC_HINTS = [
  'revenue',
  'spend',
  'cost',
  'expense',
  'profit',
  'cash',
  'mrr',
  'arr',
  'arpu',
  'aov',
  'cac',
  'ltv',
  'gmv',
  'amount',
  'cpc',
  'cpm',
  'refund',
];

const NEUTRAL_DELTA_TOKENS = new Set<string>(['spend', 'cost', 'costs', 'expense', 'expenses']);
const LOWER_BETTER_METRIC_HINTS = ['churn', 'bounce_rate', 'refund', 'error_rate', 'unsubscribe', 'cac'];

export type MetricAggregationMode = 'sum' | 'latest';

const LATEST_AGGREGATION_KEYS = new Set<string>([
  'cash',
  'mrr',
  'arr',
  'dau',
  'wau',
  'mau',
  'active_users',
  'open_deals',
  'roas',
  'blended_roas',
  'cac',
  'ltv',
  'arpu',
  'aov',
  'conversion_rate',
  'ctr',
  'cpc',
  'cpm',
  'churn_rate',
  'bounce_rate',
  'retention',
  'retention_d1',
  'retention_d7',
  'retention_d30',
]);

const LATEST_AGGREGATION_HINTS = ['_rate', '_pct', '_ratio', 'roas', 'retention'];
const LATEST_AGGREGATION_TOKENS = new Set<string>([
  'balance',
  'cash',
  'mrr',
  'arr',
  'dau',
  'wau',
  'mau',
  'roas',
  'retention',
  'arpu',
  'aov',
  'ltv',
  'cac',
  'cpc',
  'cpm',
  'ctr',
  'rate',
  'pct',
  'percent',
  'percentage',
  'per',
  'ratio',
  'avg',
  'average',
  'mean',
  'median',
  'margin',
]);

function metricTokens(metricKey: string): string[] {
  return metricKey
    .trim()
    .toLowerCase()
    .split(/[\s_-]+/)
    .filter(Boolean);
}

export function metricAggregationMode(metricKey: string): MetricAggregationMode {
  const normalized = metricKey.trim().toLowerCase().replaceAll(/[\s-]+/g, '_');
  if (LATEST_AGGREGATION_KEYS.has(normalized)) return 'latest';
  if (LATEST_AGGREGATION_HINTS.some((hint) => normalized.includes(hint))) return 'latest';
  if (normalized.includes('active_users') || normalized.includes('open_deals')) return 'latest';
  if (metricTokens(metricKey).some((token) => LATEST_AGGREGATION_TOKENS.has(token))) return 'latest';
  return 'sum';
}

export function isLastDayOfMonth(isoDate: string): boolean {
  if (!isValidCalendarDate(isoDate)) return false;
  const next = addUtcDays(isoDate, 1);
  return next.slice(0, 7) !== isoDate.slice(0, 7);
}

export function isImmediatelyPreviousMonth(previousMonth: string, currentMonth: string): boolean {
  if (!/^\d{4}-\d{2}$/.test(previousMonth) || !/^\d{4}-\d{2}$/.test(currentMonth)) return false;
  const firstOfCurrent = `${currentMonth}-01`;
  if (!isValidCalendarDate(firstOfCurrent)) return false;
  const lastOfPrev = addUtcDays(firstOfCurrent, -1);
  return lastOfPrev.slice(0, 7) === previousMonth;
}

export function shouldSyncAnalyticsUrl(mountedPathname: string | null, currentPathname: string): boolean {
  return mountedPathname !== null && currentPathname === mountedPathname;
}

const ACRONYMS: Readonly<Record<string, string>> = {
  roas: 'ROAS',
  cac: 'CAC',
  ltv: 'LTV',
  mrr: 'MRR',
  arr: 'ARR',
  gmv: 'GMV',
  arpu: 'ARPU',
  aov: 'AOV',
  dau: 'DAU',
  wau: 'WAU',
  mau: 'MAU',
  ctr: 'CTR',
  cpc: 'CPC',
  cpm: 'CPM',
  cvr: 'CVR',
  crm: 'CRM',
  kpi: 'KPI',
  roi: 'ROI',
  vat: 'VAT',
  api: 'API',
  csv: 'CSV',
  ga4: 'GA4',
  vn: 'VN',
  vnd: 'VND',
  usd: 'USD',
  eur: 'EUR',
  id: 'ID',
  d1: 'D1',
  d7: 'D7',
  d30: 'D30',
  tiktok: 'TikTok',
  shopee: 'Shopee',
  lazada: 'Lazada',
  youtube: 'YouTube',
  linkedin: 'LinkedIn',
};

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DECIMAL_RE = /^-?\d+(\.\d+)?$/;
const ZERO = new Decimal(0);
const HUNDRED = new Decimal(100);
const ONE_TENTH = new Decimal('0.1');

export function isMonetaryMetricKey(metricKey: string): boolean {
  if (metricTokens(metricKey).some((token) => NON_MONETARY_TOKENS.has(token))) {
    return false;
  }
  const lower = metricKey.toLowerCase();
  return CURRENCY_METRIC_HINTS.some((hint) => lower.includes(hint));
}

export function isValidCalendarDate(iso: string): boolean {
  if (!ISO_DATE_RE.test(iso)) return false;
  const parts = iso.split('-');
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  const d = Number(parts[2]);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (y < 1970 || y > 9999 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function addUtcDays(isoDate: string, deltaDays: number): string {
  const parts = isoDate.split('-');
  const yNum = Number(parts[0]);
  const mNum = Number(parts[1]);
  const dNum = Number(parts[2]);
  const dt = new Date(Date.UTC(yNum, mNum - 1, dNum + deltaDays));
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function inclusiveDayCount(from: string, to: string): number {
  const fromMs = Date.parse(`${from}T00:00:00Z`);
  const toMs = Date.parse(`${to}T00:00:00Z`);
  return Math.floor((toMs - fromMs) / 86_400_000) + 1;
}

export function resolveViewerTimeZone(fallback = 'Asia/Ho_Chi_Minh'): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone?.trim();
    if (tz && tz.length > 0 && tz.length <= 64) {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return tz;
    }
  } catch {
    // Fall back safely when Intl lacks timezone support or returns an invalid string.
  }
  return fallback;
}

export function todayInTimeZone(timeZone?: string, now: Date = new Date()): string {
  const tz = timeZone?.trim();
  if (!tz) return vietnamToday(now);
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      })
        .formatToParts(now)
        .map((part) => [part.type, part.value]),
    );
    const iso = `${parts.year}-${parts.month}-${parts.day}`;
    return isValidCalendarDate(iso) ? iso : vietnamToday(now);
  } catch {
    return vietnamToday(now);
  }
}

export function rangeForWindow(days: AnalyticsWindowDays, today = vietnamToday(new Date())): { from: string; to: string } {
  return {
    from: addUtcDays(today, -(days - 1)),
    to: today,
  };
}

export type DateRangeValidationResult =
  | { ok: true; from: string; to: string; days: number }
  | { ok: false; error: 'invalid_date' | 'inverted_range' | 'span_too_large'; maxDays: number };

export function validateCustomDateRange(
  from: string,
  to: string,
  maxDays = ANALYTICS_SERIES_MAX_DAYS,
): DateRangeValidationResult {
  const cleanFrom = from.trim();
  const cleanTo = to.trim();
  if (!isValidCalendarDate(cleanFrom) || !isValidCalendarDate(cleanTo)) {
    return { ok: false, error: 'invalid_date', maxDays };
  }
  if (cleanFrom > cleanTo) {
    return { ok: false, error: 'inverted_range', maxDays };
  }
  const days = inclusiveDayCount(cleanFrom, cleanTo);
  if (days > maxDays) {
    return { ok: false, error: 'span_too_large', maxDays };
  }
  return { ok: true, from: cleanFrom, to: cleanTo, days };
}

export function previousPeriodRange(from: string, to: string): { from: string; to: string } | null {
  const valid = validateCustomDateRange(from, to);
  if (!valid.ok) return null;
  const prevTo = addUtcDays(valid.from, -1);
  const prevFrom = addUtcDays(prevTo, -(valid.days - 1));
  if (!isValidCalendarDate(prevFrom) || !isValidCalendarDate(prevTo)) return null;
  return { from: prevFrom, to: prevTo };
}

export interface AnalyticsUrlState {
  tab: AnalyticsTab;
  preset: AnalyticsRangePreset;
  from: string;
  to: string;
  metric: string;
  view: AnalyticsViewMode;
}

function parseTabParam(raw: string | null): AnalyticsTab {
  if (raw === 'overview' || raw === 'funnels' || raw === 'sources' || raw === 'saved_views') {
    return raw;
  }
  return 'overview';
}

function parseViewParam(raw: string | null): AnalyticsViewMode {
  return raw === 'table' ? 'table' : 'chart';
}

function parsePresetParam(raw: string | null): AnalyticsRangePreset | null {
  if (raw === '7') return 7;
  if (raw === '30') return 30;
  if (raw === '90') return 90;
  if (raw === 'custom') return 'custom';
  return null;
}

export function readAnalyticsUrlState(search: string, today = vietnamToday(new Date())): AnalyticsUrlState {
  const params = new URLSearchParams(search);
  const tab = parseTabParam(params.get('tab'));
  const view = parseViewParam(params.get('view'));
  const metric = (params.get('metric') ?? '').trim().slice(0, 120);
  const rangeParam = parsePresetParam(params.get('range'));
  const fromParam = params.get('from');
  const toParam = params.get('to');

  if (fromParam && toParam) {
    const validated = validateCustomDateRange(fromParam, toParam);
    if (validated.ok) {
      if (rangeParam && rangeParam !== 'custom') {
        const presetRange = rangeForWindow(rangeParam, today);
        if (presetRange.from === validated.from && presetRange.to === validated.to) {
          return { tab, preset: rangeParam, from: validated.from, to: validated.to, metric, view };
        }
      }
      return { tab, preset: 'custom', from: validated.from, to: validated.to, metric, view };
    }
  }

  const preset: AnalyticsWindowDays = rangeParam && rangeParam !== 'custom' ? rangeParam : 30;
  const bounds = rangeForWindow(preset, today);
  return { tab, preset, from: bounds.from, to: bounds.to, metric, view };
}

export function buildAnalyticsUrlSearch(state: AnalyticsUrlState, currentSearch = ''): string {
  const params = new URLSearchParams(currentSearch);

  if (state.tab === 'overview') {
    params.delete('tab');
  } else {
    params.set('tab', state.tab);
  }

  if (state.preset === 'custom') {
    params.set('range', 'custom');
    params.set('from', state.from);
    params.set('to', state.to);
  } else {
    if (state.preset === 30) {
      params.delete('range');
    } else {
      params.set('range', String(state.preset));
    }
    params.delete('from');
    params.delete('to');
  }

  const cleanMetric = state.metric.trim();
  if (cleanMetric) {
    params.set('metric', cleanMetric);
  } else {
    params.delete('metric');
  }

  if (state.view === 'table') {
    params.set('view', 'table');
  } else {
    params.delete('view');
  }

  const built = params.toString();
  return built ? `?${built}` : '';
}

export function humanizeMetricKey(metricKey: string): string {
  const cleaned = metricKey.trim().replaceAll(/[_-]+/g, ' ').replaceAll(/\s+/g, ' ');
  if (!cleaned) return metricKey;
  return cleaned
    .split(' ')
    .map((word) => {
      const lower = word.toLowerCase();
      const acronym = ACRONYMS[lower];
      if (acronym) return acronym;
      if (!word) return word;
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(' ');
}

export function resolveKnownMetricKey(metricKey: string): KnownMetricKey | null {
  const normalized = metricKey.trim().toLowerCase().replaceAll(/[\s-]+/g, '_');
  if (KNOWN_METRIC_KEY_SET.has(normalized)) {
    return normalized as KnownMetricKey;
  }
  return null;
}

export function formatMetricLabel(
  metricKey: string,
  translateKnown: (key: KnownMetricKey) => string,
): string {
  const known = resolveKnownMetricKey(metricKey);
  if (known) return translateKnown(known);
  return humanizeMetricKey(metricKey);
}

export type DeltaStatus = 'up' | 'down' | 'flat' | 'new_from_zero' | 'zero_both' | 'unavailable';
export type DeltaTone = 'positive' | 'negative' | 'neutral';

export interface PeriodDelta {
  status: DeltaStatus;
  current: string;
  previous: string;
  diff: string;
  pct: string | null;
  absPctRounded: string | null;
  isTinyChange: boolean;
}

function parseDecimalSafe(value: string | null | undefined): DecimalValue | null {
  if (value === null || value === undefined) return null;
  const cleaned = value.trim().replaceAll(/\s+/g, '');
  if (!DECIMAL_RE.test(cleaned)) return null;
  try {
    return money(cleaned);
  } catch {
    return null;
  }
}

export function hasPositiveAmount(value: string | null | undefined): boolean {
  const parsed = parseDecimalSafe(value);
  return parsed !== null && parsed.gt(ZERO);
}

function formatRoundedPct(value: DecimalValue): string {
  const rounded = value.abs().toDecimalPlaces(1, Decimal.ROUND_HALF_UP);
  const fixed = rounded.toFixed(1);
  return fixed.endsWith('.0') ? fixed.slice(0, -2) : fixed;
}

export function computePeriodDelta(
  currentValue: string | null | undefined,
  previousValue: string | null | undefined,
): PeriodDelta {
  const current = parseDecimalSafe(currentValue);
  const previous = parseDecimalSafe(previousValue);
  if (!current || !previous) {
    return {
      status: 'unavailable',
      current: currentValue ?? '',
      previous: previousValue ?? '',
      diff: '0',
      pct: null,
      absPctRounded: null,
      isTinyChange: false,
    };
  }

  const diff = current.minus(previous);
  if (previous.isZero()) {
    if (current.isZero()) {
      return {
        status: 'zero_both',
        current: current.toFixed(),
        previous: previous.toFixed(),
        diff: '0',
        pct: '0',
        absPctRounded: '0',
        isTinyChange: false,
      };
    }
    return {
      status: 'new_from_zero',
      current: current.toFixed(),
      previous: '0',
      diff: diff.toFixed(),
      pct: null,
      absPctRounded: null,
      isTinyChange: false,
    };
  }

  if (diff.isZero()) {
    return {
      status: 'flat',
      current: current.toFixed(),
      previous: previous.toFixed(),
      diff: '0',
      pct: '0',
      absPctRounded: '0',
      isTinyChange: false,
    };
  }

  // Divide by abs(previous) so negative-to-less-negative reports a positive improvement
  // (e.g. -100 to -50 => +50%, -100 to -150 => -50%).
  const rawPct = diff.div(previous.abs()).times(HUNDRED);
  const isTinyChange = rawPct.abs().lt(ONE_TENTH);
  const absPctRounded = isTinyChange ? '0.1' : formatRoundedPct(rawPct);
  const status: DeltaStatus = diff.gt(ZERO) ? 'up' : 'down';
  const pct = isTinyChange
    ? null
    : `${status === 'up' ? '+' : '-'}${rawPct.abs().toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed()}`;

  return {
    status,
    current: current.toFixed(),
    previous: previous.toFixed(),
    diff: diff.toFixed(),
    pct,
    absPctRounded,
    isTinyChange,
  };
}

export function periodDeltaFromKpiDelta(
  kpi: AnalyticsKpiDelta | null | undefined,
  options?: { withheld?: boolean | undefined },
): PeriodDelta {
  if (!kpi) {
    return {
      status: 'unavailable',
      current: '',
      previous: '',
      diff: '0',
      pct: null,
      absPctRounded: null,
      isTinyChange: false,
    };
  }
  const current = parseDecimalSafe(kpi.current);
  const previous = parseDecimalSafe(kpi.previous);
  if (!current || !previous) {
    return {
      status: 'unavailable',
      current: kpi.current,
      previous: kpi.previous,
      diff: '0',
      pct: null,
      absPctRounded: null,
      isTinyChange: false,
    };
  }

  const diff = current.minus(previous);
  if (options?.withheld) {
    return {
      status: 'unavailable',
      current: current.toFixed(),
      previous: previous.toFixed(),
      diff: diff.toFixed(),
      pct: null,
      absPctRounded: null,
      isTinyChange: false,
    };
  }

  if (kpi.deltaPct === null) {
    if (previous.isZero()) {
      if (current.isZero()) {
        return {
          status: 'zero_both',
          current: current.toFixed(),
          previous: '0',
          diff: '0',
          pct: '0',
          absPctRounded: '0',
          isTinyChange: false,
        };
      }
      return {
        status: 'new_from_zero',
        current: current.toFixed(),
        previous: '0',
        diff: diff.toFixed(),
        pct: null,
        absPctRounded: null,
        isTinyChange: false,
      };
    }
    // Backend explicitly withheld deltaPct (e.g. incomplete month, future period, or truncated CRM sample).
    return {
      status: 'unavailable',
      current: current.toFixed(),
      previous: previous.toFixed(),
      diff: diff.toFixed(),
      pct: null,
      absPctRounded: null,
      isTinyChange: false,
    };
  }

  const parsedPct = parseDecimalSafe(kpi.deltaPct);
  if (!parsedPct) {
    return {
      status: 'unavailable',
      current: current.toFixed(),
      previous: previous.toFixed(),
      diff: diff.toFixed(),
      pct: null,
      absPctRounded: null,
      isTinyChange: false,
    };
  }

  if (diff.isZero()) {
    return {
      status: 'flat',
      current: current.toFixed(),
      previous: previous.toFixed(),
      diff: '0',
      pct: '0',
      absPctRounded: '0',
      isTinyChange: false,
    };
  }

  const isTinyChange = parsedPct.abs().lt(ONE_TENTH);
  const absPctRounded = isTinyChange ? '0.1' : formatRoundedPct(parsedPct);
  const status: DeltaStatus = diff.gt(ZERO) ? 'up' : 'down';
  const pct = isTinyChange
    ? null
    : `${status === 'up' ? '+' : '-'}${parsedPct.abs().toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed()}`;

  return {
    status,
    current: current.toFixed(),
    previous: previous.toFixed(),
    diff: diff.toFixed(),
    pct,
    absPctRounded,
    isTinyChange,
  };
}

export function alertToPeriodDelta(
  alert: Pick<AnalyticsAlertView, 'actualValue' | 'baselineValue' | 'deltaPct'>,
): PeriodDelta {
  const previous = parseDecimalSafe(alert.baselineValue);
  const current = parseDecimalSafe(alert.actualValue);
  const diff = current && previous ? current.minus(previous).toFixed() : '0';
  const deltaPct = previous && previous.isZero() ? null : alert.deltaPct;
  return periodDeltaFromKpiDelta({
    current: alert.actualValue,
    previous: alert.baselineValue,
    delta: diff,
    deltaPct,
  });
}

export interface AlertAcknowledgeOptimisticEntry {
  item: AnalyticsAlertView | null;
  index: number;
}

export function isUnacknowledgedOnlyAlertQueryKey(queryKey: readonly unknown[]): boolean {
  return queryKey.some(
    (part) =>
      typeof part === 'object' &&
      part !== null &&
      (('unacknowledgedOnly' in part &&
        (part as { unacknowledgedOnly?: boolean }).unacknowledgedOnly === true) ||
        ('input' in part &&
          typeof (part as { input?: { unacknowledgedOnly?: boolean } }).input === 'object' &&
          (part as { input?: { unacknowledgedOnly?: boolean } }).input?.unacknowledgedOnly === true)),
  );
}

export function applyOptimisticAlertAcknowledge(
  cache: AnalyticsAlertListView | undefined,
  alertId: string,
  nowIso: string,
  options: { isUnackOnly: boolean; knownUnacknowledged: boolean },
): { next: AnalyticsAlertListView; rollback: AlertAcknowledgeOptimisticEntry } | null {
  if (!cache) return null;
  const index = cache.items.findIndex((item) => item.id === alertId);
  const target = index >= 0 ? cache.items[index] : undefined;
  if (target && target.acknowledgedAt !== null) return null;
  if (!target && (!options.knownUnacknowledged || cache.unacknowledgedCount === 0)) return null;

  const nextItems = !target
    ? cache.items
    : options.isUnackOnly
      ? cache.items.filter((item) => item.id !== alertId)
      : cache.items.map((item) =>
          item.id === alertId ? { ...item, acknowledgedAt: nowIso, updatedAt: nowIso } : item,
        );

  return {
    next: {
      items: nextItems,
      unacknowledgedCount: Math.max(0, cache.unacknowledgedCount - 1),
    },
    rollback: {
      item: target ?? null,
      index,
    },
  };
}

export function revertOptimisticAlertAcknowledge(
  current: AnalyticsAlertListView | undefined,
  alertId: string,
  optimisticAt: string,
  entry: AlertAcknowledgeOptimisticEntry,
): AnalyticsAlertListView | undefined {
  if (!current) return current;
  if (!entry.item) {
    return {
      ...current,
      unacknowledgedCount: current.unacknowledgedCount + 1,
    };
  }
  const existingIdx = current.items.findIndex((item) => item.id === alertId);
  if (existingIdx >= 0) {
    const existing = current.items[existingIdx];
    if (existing?.acknowledgedAt !== optimisticAt) {
      return current;
    }
    return {
      items: current.items.map((item) => (item.id === alertId ? entry.item! : item)),
      unacknowledgedCount: current.unacknowledgedCount + 1,
    };
  }
  const nextItems = [...current.items];
  nextItems.splice(Math.min(entry.index, nextItems.length), 0, entry.item);
  return {
    items: nextItems,
    unacknowledgedCount: current.unacknowledgedCount + 1,
  };
}

export type AlertFocusTarget =
  | { kind: 'button'; id: string }
  | { kind: 'card'; id: string }
  | { kind: 'container' };

export function resolveNextAlertFocusTarget(
  orderedIds: readonly string[],
  acknowledgedId: string,
  mountedAckButtonIds: ReadonlySet<string>,
  mountedCardIds: ReadonlySet<string>,
): AlertFocusTarget {
  const index = orderedIds.indexOf(acknowledgedId);
  if (index >= 0) {
    for (let i = index + 1; i < orderedIds.length; i += 1) {
      const id = orderedIds[i];
      if (id !== undefined && mountedAckButtonIds.has(id)) {
        return { kind: 'button', id };
      }
    }
    for (let i = index - 1; i >= 0; i -= 1) {
      const id = orderedIds[i];
      if (id !== undefined && mountedAckButtonIds.has(id)) {
        return { kind: 'button', id };
      }
    }
    for (let i = index + 1; i < orderedIds.length; i += 1) {
      const id = orderedIds[i];
      if (id !== undefined && mountedCardIds.has(id)) {
        return { kind: 'card', id };
      }
    }
    for (let i = index - 1; i >= 0; i -= 1) {
      const id = orderedIds[i];
      if (id !== undefined && mountedCardIds.has(id)) {
        return { kind: 'card', id };
      }
    }
  }
  if (mountedCardIds.has(acknowledgedId)) {
    return { kind: 'card', id: acknowledgedId };
  }
  return { kind: 'container' };
}

export function pruneAcknowledgeErrors(
  errorsById: ReadonlyMap<string, string>,
  items: readonly Pick<AnalyticsAlertView, 'id' | 'acknowledgedAt'>[],
  acknowledgingIds?: ReadonlySet<string>,
): ReadonlyMap<string, string> {
  if (errorsById.size === 0) return errorsById;
  const byId = new Map<string, Pick<AnalyticsAlertView, 'id' | 'acknowledgedAt'>>();
  for (const item of items) {
    byId.set(item.id, item);
  }
  let changed = false;
  const next = new Map<string, string>();
  for (const [alertId, message] of errorsById.entries()) {
    if (acknowledgingIds?.has(alertId)) {
      next.set(alertId, message);
      continue;
    }
    const match = byId.get(alertId);
    if (!match || match.acknowledgedAt !== null) {
      changed = true;
      continue;
    }
    next.set(alertId, message);
  }
  return changed ? next : errorsById;
}

export function pickAuthoritativeAlertCount(
  entries: ReadonlyArray<{ data: AnalyticsAlertListView | undefined; isFresh: boolean }>,
): number | null {
  for (const entry of entries) {
    if (entry.isFresh && entry.data !== undefined) {
      return entry.data.unacknowledgedCount;
    }
  }
  return null;
}

export function deltaToneForMetric(delta: PeriodDelta, metricKey?: string): DeltaTone {
  if (delta.status !== 'up' && delta.status !== 'down') return 'neutral';
  if (!metricKey) return delta.status === 'up' ? 'positive' : 'negative';

  const normalized = metricKey.trim().toLowerCase().replaceAll(/[\s-]+/g, '_');
  const isLowerBetter = LOWER_BETTER_METRIC_HINTS.some((hint) => normalized.includes(hint));
  if (isLowerBetter) {
    return delta.status === 'down' ? 'positive' : 'negative';
  }

  if (metricTokens(metricKey).some((token) => NEUTRAL_DELTA_TOKENS.has(token))) return 'neutral';

  return delta.status === 'up' ? 'positive' : 'negative';
}

export interface AggregatedMetricPoint {
  date: string;
  value: string;
  numericValue: number;
  sampleCount: number;
  rowCount: number;
}

export interface MetricSeriesGroup {
  groupKey: string;
  metricKey: string;
  currencyCode: string;
  isMonetary: boolean;
  aggregation: MetricAggregationMode;
  total: string;
  summaryValue: string;
  latest: AggregatedMetricPoint;
  points: AggregatedMetricPoint[];
}

export function groupSeriesByMetric(series: readonly AnalyticsDailyMetricPoint[]): MetricSeriesGroup[] {
  const buckets = new Map<
    string,
    {
      metricKey: string;
      currencyCode: string;
      byDate: Map<string, { value: DecimalValue; sampleCount: number; rowCount: number }>;
    }
  >();

  for (const point of series) {
    const currency = point.currencyCode.trim().toUpperCase();
    const groupKey = `${point.metricKey}\0${currency}`;
    let bucket = buckets.get(groupKey);
    if (!bucket) {
      bucket = {
        metricKey: point.metricKey,
        currencyCode: currency,
        byDate: new Map(),
      };
      buckets.set(groupKey, bucket);
    }

    const parsed = parseDecimalSafe(point.value) ?? ZERO;
    const existing = bucket.byDate.get(point.date);
    if (existing) {
      existing.value = existing.value.plus(parsed);
      existing.sampleCount += point.sampleCount;
      existing.rowCount += point.rowCount;
    } else {
      bucket.byDate.set(point.date, {
        value: parsed,
        sampleCount: point.sampleCount,
        rowCount: point.rowCount,
      });
    }
  }

  const groups: MetricSeriesGroup[] = [];
  for (const [groupKey, bucket] of buckets.entries()) {
    const sortedDates = [...bucket.byDate.keys()].sort((a, b) => a.localeCompare(b));
    let total = ZERO;
    const points: AggregatedMetricPoint[] = [];
    for (const date of sortedDates) {
      const entry = bucket.byDate.get(date);
      if (!entry) continue;
      total = total.plus(entry.value);
      const valStr = entry.value.toDecimalPlaces(6).toFixed();
      points.push({
        date,
        value: valStr,
        numericValue: entry.value.toNumber(),
        sampleCount: entry.sampleCount,
        rowCount: entry.rowCount,
      });
    }
    const latest = points[points.length - 1];
    if (!latest) continue;
    const totalStr = total.toDecimalPlaces(6).toFixed();
    const aggregation = metricAggregationMode(bucket.metricKey);
    groups.push({
      groupKey,
      metricKey: bucket.metricKey,
      currencyCode: bucket.currencyCode,
      isMonetary: isMonetaryMetricKey(bucket.metricKey),
      aggregation,
      total: totalStr,
      summaryValue: aggregation === 'latest' ? latest.value : totalStr,
      latest,
      points,
    });
  }

  return groups.sort((a, b) => {
    const byMetric = a.metricKey.localeCompare(b.metricKey);
    if (byMetric !== 0) return byMetric;
    return a.currencyCode.localeCompare(b.currencyCode);
  });
}

export function sumSeriesForMetricCurrency(
  series: readonly AnalyticsDailyMetricPoint[],
  metricKey: string,
  currencyCode: string,
): string | null {
  const targetCurrency = currencyCode.trim().toUpperCase();
  let matched = false;
  let total = ZERO;
  for (const point of series) {
    if (point.metricKey !== metricKey) continue;
    if (point.currencyCode.trim().toUpperCase() !== targetCurrency) continue;
    const parsed = parseDecimalSafe(point.value);
    if (!parsed) continue;
    matched = true;
    total = total.plus(parsed);
  }
  return matched ? total.toDecimalPlaces(6).toFixed() : null;
}

export function comparisonValueForMetricCurrency(
  series: readonly AnalyticsDailyMetricPoint[],
  metricKey: string,
  currencyCode: string,
  aggregation: MetricAggregationMode = metricAggregationMode(metricKey),
): string | null {
  if (aggregation === 'sum') {
    return sumSeriesForMetricCurrency(series, metricKey, currencyCode);
  }
  const targetCurrency = currencyCode.trim().toUpperCase();
  const byDate = new Map<string, DecimalValue>();
  for (const point of series) {
    if (point.metricKey !== metricKey) continue;
    if (point.currencyCode.trim().toUpperCase() !== targetCurrency) continue;
    const parsed = parseDecimalSafe(point.value);
    if (!parsed) continue;
    const prev = byDate.get(point.date);
    byDate.set(point.date, prev ? prev.plus(parsed) : parsed);
  }
  if (byDate.size === 0) return null;
  const sortedDates = [...byDate.keys()].sort((a, b) => a.localeCompare(b));
  const latestDate = sortedDates[sortedDates.length - 1];
  if (!latestDate) return null;
  const latestVal = byDate.get(latestDate);
  return latestVal ? latestVal.toDecimalPlaces(6).toFixed() : null;
}

export interface ChartPointCoord {
  x: number;
  y: number;
  index: number;
  point: AggregatedMetricPoint;
  barY: number;
  barHeight: number;
}

export interface ChartGeometry {
  minDomain: number;
  maxDomain: number;
  hasNegative: boolean;
  zeroY: number;
  baselineY: number;
  plotLeft: number;
  plotRight: number;
  plotTop: number;
  plotBottom: number;
  plotWidth: number;
  plotHeight: number;
  barWidth: number;
  coords: ChartPointCoord[];
  polyline: string;
  areaPath: string;
}

export interface ChartDimensions {
  width: number;
  height: number;
  padLeft: number;
  padRight: number;
  padTop: number;
  padBottom: number;
}

function utcEpochDay(isoDate: string): number | null {
  if (!isValidCalendarDate(isoDate)) return null;
  const ms = Date.parse(`${isoDate}T00:00:00Z`);
  return Number.isFinite(ms) ? Math.floor(ms / 86_400_000) : null;
}

export function buildChartGeometry(
  points: readonly AggregatedMetricPoint[],
  dims: ChartDimensions,
): ChartGeometry | null {
  if (points.length === 0) return null;

  const plotLeft = dims.padLeft;
  const plotRight = dims.width - dims.padRight;
  const plotTop = dims.padTop;
  const plotBottom = dims.height - dims.padBottom;
  const plotWidth = Math.max(1, plotRight - plotLeft);
  const plotHeight = Math.max(1, plotBottom - plotTop);

  const values = points.map((p) => (Number.isFinite(p.numericValue) ? p.numericValue : 0));
  const rawMin = Math.min(...values);
  const rawMax = Math.max(...values);
  const hasNegative = rawMin < 0;

  let minDomain = Math.min(rawMin, 0);
  let maxDomain = Math.max(rawMax, 0);

  if (minDomain === maxDomain) {
    // All points are 0 (or single point equal to 0): create a clean symmetric range around 0.
    minDomain = hasNegative ? -1 : 0;
    maxDomain = 1;
  } else if (rawMin === rawMax) {
    // Single value or flat non-zero line: keep zero anchored nicely with small headroom above/below.
    const pad = Math.abs(rawMax) * 0.15;
    if (rawMax > 0) {
      maxDomain = rawMax + pad;
      minDomain = 0;
    } else {
      minDomain = rawMin - pad;
      maxDomain = 0;
    }
  } else {
    const span = maxDomain - minDomain;
    if (maxDomain > 0) maxDomain += span * 0.08;
    if (minDomain < 0) minDomain -= span * 0.08;
  }

  const domainSpan = Math.max(1e-9, maxDomain - minDomain);
  const yForValue = (val: number): number => {
    const ratio = (val - minDomain) / domainSpan;
    return plotBottom - ratio * plotHeight;
  };

  const zeroY = yForValue(0);
  const baselineY = Math.min(plotBottom, Math.max(plotTop, zeroY));
  const count = points.length;

  // Map X strictly by calendar day offset when dates are valid so sparse series never distort trends.
  const epochDays = points.map((p) => utcEpochDay(p.date));
  const allValidDates = epochDays.every((d): d is number => d !== null);
  const firstDay = allValidDates ? (epochDays[0] ?? 0) : 0;
  const lastDay = allValidDates ? (epochDays[count - 1] ?? 0) : 0;
  const daySpan = lastDay - firstDay;

  const xs = points.map((_point, index) => {
    if (count === 1) return plotLeft + plotWidth / 2;
    if (allValidDates && daySpan > 0) {
      const d = epochDays[index] ?? firstDay;
      return plotLeft + ((d - firstDay) / daySpan) * plotWidth;
    }
    return plotLeft + (index / (count - 1)) * plotWidth;
  });

  let minGap = plotWidth;
  for (let i = 1; i < xs.length; i += 1) {
    const prevX = xs[i - 1];
    const currX = xs[i];
    if (prevX !== undefined && currX !== undefined) {
      const gap = Math.abs(currX - prevX);
      if (gap > 0 && gap < minGap) minGap = gap;
    }
  }
  const defaultBarW = Math.min(28, (plotWidth / Math.max(1, count)) * 0.62);
  const barWidth = Math.max(4, Math.min(defaultBarW, minGap * 0.72));

  const coords: ChartPointCoord[] = points.map((point, index) => {
    const safeVal = Number.isFinite(point.numericValue) ? point.numericValue : 0;
    const x = xs[index] ?? plotLeft + plotWidth / 2;
    const y = yForValue(safeVal);
    const barTop = Math.min(y, baselineY);
    const rawBarHeight = Math.abs(baselineY - y);
    const barHeight = safeVal === 0 ? 0 : Math.max(2, rawBarHeight);
    return {
      x,
      y,
      index,
      point,
      barY: safeVal >= 0 ? Math.min(barTop, baselineY - barHeight) : baselineY,
      barHeight,
    };
  });

  const polyline = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
  const first = coords[0];
  const last = coords[coords.length - 1];
  const areaPath =
    coords.length >= 2 && first && last
      ? `M ${first.x.toFixed(1)} ${baselineY.toFixed(1)} ${coords
          .map((c) => `L ${c.x.toFixed(1)} ${c.y.toFixed(1)}`)
          .join(' ')} L ${last.x.toFixed(1)} ${baselineY.toFixed(1)} Z`
      : '';

  return {
    minDomain,
    maxDomain,
    hasNegative,
    zeroY,
    baselineY,
    plotLeft,
    plotRight,
    plotTop,
    plotBottom,
    plotWidth,
    plotHeight,
    barWidth,
    coords,
    polyline,
    areaPath,
  };
}

export function formatCompactAxisValue(value: number, locale: 'en' | 'vi'): string {
  if (!Number.isFinite(value)) return '0';
  const intlLocale = locale === 'vi' ? 'vi-VN' : 'en-US';
  return new Intl.NumberFormat(intlLocale, {
    notation: 'compact',
    maximumFractionDigits: 1,
  }).format(value);
}

export function formatShortAxisDate(isoDate: string, locale: 'en' | 'vi'): string {
  const parts = isoDate.split('-');
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  const d = Number(parts[2]);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return isoDate;
  const intlLocale = locale === 'vi' ? 'vi-VN' : 'en-US';
  return new Intl.DateTimeFormat(intlLocale, {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(y, m - 1, d)));
}
