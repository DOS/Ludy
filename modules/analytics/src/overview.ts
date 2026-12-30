// SPDX-License-Identifier: AGPL-3.0-only
// Analytics V1 Wave 1: zero-setup cross-app Executive Overview command (#9060) and bounded daily rollup series query (#9127).
// Reads Finance, CRM, and Marketing summaries strictly through ctx.query(...) (never cross-module SQL, plan section 5.4)
// and formats all monetary totals as decimal strings via @ludy/l10n-vn money helpers.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  ANALYTICS_SERIES_MAX_DAYS,
  zAnalyticsOverviewGetInput,
  zAnalyticsOverviewSeriesInput,
  type AnalyticsDailyMetricPoint,
  type AnalyticsKpiDelta,
  type AnalyticsOverviewComparison,
  type AnalyticsOverviewSeriesView,
  type AnalyticsOverviewView,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money, sum, toMoney } from '@ludy/l10n-vn';
import { isValidIsoDate } from './metrics.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const DEFAULT_CURRENCY = 'VND';
const DEFAULT_TIME_ZONE = 'Asia/Ho_Chi_Minh';
const DEFAULT_SERIES_WINDOW_DAYS = 30;
const MAX_ADS_ACCOUNTS_SAMPLE = 25;
const MAX_CRM_DEAL_PAGES = 10;
const MAX_TZ_CACHE = 64;
const MAX_SERIES_POINTS = ANALYTICS_SERIES_MAX_DAYS * 20;

const tzFormatters = new Map<string, Intl.DateTimeFormat>();

function canonicalizeTimeZone(raw: string): string {
  return raw === 'Asia/Saigon' ? DEFAULT_TIME_ZONE : raw;
}

function getTzFormatter(timeZone: string): { canonical: string; formatter: Intl.DateTimeFormat } {
  const direct = tzFormatters.get(timeZone);
  if (direct) return { canonical: timeZone, formatter: direct };
  const probe = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const canonical = canonicalizeTimeZone(probe.resolvedOptions().timeZone);
  const cached = tzFormatters.get(canonical);
  if (cached) return { canonical, formatter: cached };
  if (tzFormatters.size >= MAX_TZ_CACHE) {
    const oldest = tzFormatters.keys().next().value;
    if (oldest !== undefined) tzFormatters.delete(oldest);
  }
  tzFormatters.set(canonical, probe);
  return { canonical, formatter: probe };
}

export function resolveTimeZone(raw?: string): string {
  const tz = (raw ?? DEFAULT_TIME_ZONE).trim();
  if (tz.length === 0 || tz.length > 64) {
    throw new DomainError('VALIDATION', 400, 'Invalid IANA time zone');
  }
  try {
    return getTzFormatter(tz).canonical;
  } catch {
    throw new DomainError('VALIDATION', 400, `Invalid IANA time zone: ${tz}`);
  }
}

export function dateInTimeZone(timeZone: string, atMs: number): string {
  const parts = Object.fromEntries(
    getTzFormatter(timeZone).formatter.formatToParts(new Date(atMs)).map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function previousMonthKey(month: string): string {
  const [yStr, mStr] = month.split('-');
  const year = Number(yStr);
  const mon = Number(mStr);
  if (mon === 1) {
    return `${String(year - 1).padStart(4, '0')}-12`;
  }
  return `${String(year).padStart(4, '0')}-${String(mon - 1).padStart(2, '0')}`;
}

export function isFullCalendarMonthRange(from: string, to: string): boolean {
  const month = from.slice(0, 7);
  if (month !== to.slice(0, 7)) return false;
  const full = monthRange(month);
  return from === full.from && to === full.to;
}

/**
 * Resolves equal-length comparison bounds for a calendar month.
 * If `month` is currently incomplete as of `today` (in the org/requested time zone),
 * clamps `range.to` to `today` and `prevRange.to` to the matching day in the previous month
 * (capped at the previous month's last day), preventing partial-month vs full-month distortion.
 */
export function monthToDateRanges(
  month: string,
  today: string,
): { range: { from: string; to: string }; prevRange: { from: string; to: string }; isIncompleteMonth: boolean } {
  const fullCurrent = monthRange(month);
  const fullPrev = monthRange(previousMonthKey(month));
  if (today >= fullCurrent.from && today < fullCurrent.to) {
    const dayOfMonth = Number(today.slice(8, 10));
    const prevLastDay = Number(fullPrev.to.slice(8, 10));
    const prevMonth = fullPrev.from.slice(0, 7);
    const prevTo = `${prevMonth}-${String(Math.min(dayOfMonth, prevLastDay)).padStart(2, '0')}`;
    return {
      range: { from: fullCurrent.from, to: today },
      prevRange: { from: fullPrev.from, to: prevTo },
      isIncompleteMonth: true,
    };
  }
  return {
    range: fullCurrent,
    prevRange: fullPrev,
    isIncompleteMonth: false,
  };
}

export function previousPeriodRange(from: string, to: string): { from: string; to: string } {
  if (isFullCalendarMonthRange(from, to)) {
    return monthRange(previousMonthKey(from.slice(0, 7)));
  }
  const days = inclusiveDayCount(from, to);
  const previousTo = addUtcDays(from, -1);
  return {
    from: addUtcDays(previousTo, -(days - 1)),
    to: previousTo,
  };
}

function normalizeZeroString(value: string): string {
  return value === '-0' || /^-0\.0+$/.test(value) ? '0' : value;
}

/**
 * Computes an exact decimal.js period-over-period delta.
 * Returns deltaPct as null when the previous baseline is 0 (never Infinity/NaN).
 * Uses abs(previous) for the denominator so negative baselines trend in the intuitive direction.
 */
export function computeKpiDelta(current: string, previous: string, decimals = 4): AnalyticsKpiDelta {
  const now = money(current);
  const before = money(previous);
  const diff = now.minus(before);
  const deltaPct = before.isZero()
    ? null
    : normalizeZeroString(diff.div(before.abs()).times(100).toDecimalPlaces(2).toFixed());
  return {
    current: normalizeZeroString(now.toDecimalPlaces(decimals).toFixed()),
    previous: normalizeZeroString(before.toDecimalPlaces(decimals).toFixed()),
    delta: normalizeZeroString(diff.toDecimalPlaces(decimals).toFixed()),
    deltaPct,
  };
}

async function loadOrgCurrency(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<string> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select('base_currency')
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  const normalized = row?.base_currency?.trim().toUpperCase();
  return normalized && /^[A-Z]{3}$/.test(normalized) ? normalized : DEFAULT_CURRENCY;
}

interface FinanceOverviewShape {
  from?: string;
  to?: string;
  previousFrom?: string;
  previousTo?: string;
  cash?: { amount?: string; previous?: string };
  profit?: { amount?: string; previous?: string };
  months?: Array<{
    month?: string;
    revenue?: string;
    costs?: string;
    profit?: string;
  }>;
}

interface CrmDealCursorShape {
  createdAt: string;
  id: string;
}

interface CrmDealPageShape {
  items?: Array<{
    stageKind?: string;
    amount?: string | null;
    currency?: string | null;
    closedAt?: string | null;
  }>;
  next?: CrmDealCursorShape | null;
}

interface AdsAccountItemShape {
  id: string;
  currency?: string | null;
}

interface AdsSpendSummaryShape {
  total?: {
    spend?: string;
  };
}

interface CrossAppKpis {
  currencyCode: string;
  sources: { total: number; active: number };
  finance: { available: boolean; revenue: string; expenses: string; profit: string; cash: string };
  crm: { available: boolean; openDealsCount: number; wonDealsCount: number; pipelineAmount: string; wonAmount: string };
  marketing: { available: boolean; adAccountsCount: number; adSpend: string; blendedRoas: string | null };
  alerts: { unacknowledgedCount: number };
  comparison: AnalyticsOverviewComparison;
}

function monthRange(month: string): { from: string; to: string } {
  const [yStr, mStr] = month.split('-');
  const year = Number(yStr);
  const mon = Number(mStr);
  const lastDay = new Date(Date.UTC(year, mon, 0)).getUTCDate();
  return {
    from: `${month}-01`,
    to: `${month}-${String(lastDay).padStart(2, '0')}`,
  };
}

function addUtcDays(isoDate: string, deltaDays: number): string {
  const [yStr, mStr, dStr] = isoDate.split('-');
  const dt = new Date(Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr) + deltaDays));
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function inclusiveDayCount(from: string, to: string): number {
  const fromMs = Date.parse(`${from}T00:00:00Z`);
  const toMs = Date.parse(`${to}T00:00:00Z`);
  return Math.floor((toMs - fromMs) / 86_400_000) + 1;
}

function isUnavailableModuleError(error: unknown): boolean {
  if (!(error instanceof DomainError)) return false;
  return (
    error.code === 'MODULE_OFF' ||
    error.code === 'QUERY_NOT_FOUND' ||
    error.code === 'UNKNOWN_QUERY' ||
    error.code === 'FORBIDDEN' ||
    error.code === 'NOT_FOUND'
  );
}

async function safeQuery<T>(
  ctx: Pick<QueryContext, 'query'>,
  name: string,
  input: Record<string, unknown>,
): Promise<T | null> {
  try {
    const lookup = await ctx.query<T>(name, input);
    return lookup.status === 'ok' ? lookup.value : null;
  } catch (error) {
    if (isUnavailableModuleError(error)) return null;
    throw error;
  }
}

async function loadCrossAppKpis(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'query'>,
  range: { from: string; to: string },
  month: string,
  prevRange: { from: string; to: string },
  timeZone: string,
  today: string,
): Promise<CrossAppKpis> {
  const [orgCurrency, sourceStats, alertStats] = await Promise.all([
    loadOrgCurrency(ctx),
    ctx.trx
      .selectFrom('ludy_analytics.data_source')
      .select([
        sql<string>`count(*)::text`.as('total'),
        sql<string>`count(*) FILTER (WHERE status = 'active')::text`.as('active'),
      ])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_analytics.anomaly_alert')
      .select(sql<string>`count(*)::text`.as('unacknowledged'))
      .where('org_id', '=', ctx.orgId)
      .where('acknowledged_at', 'is', null)
      .executeTakeFirst(),
  ]);

  const financeRes = await safeQuery<FinanceOverviewShape>(ctx, 'finance.overview', {
    range: 'this_month',
    asOf: range.to,
  });
  const prevMonth = previousMonthKey(month);
  const currentMonthRange = monthRange(month);
  const prevMonthRange = monthRange(prevMonth);
  const currentMonthFinance = financeRes?.months?.find((entry) => entry.month === month);
  const prevMonthFinance = financeRes?.months?.find((entry) => entry.month === prevMonth);
  const finance = financeRes
    ? {
        available: true,
        revenue: toMoney(money(currentMonthFinance?.revenue ?? '0')),
        expenses: toMoney(money(currentMonthFinance?.costs ?? '0')),
        profit: toMoney(money(financeRes.profit?.amount ?? currentMonthFinance?.profit ?? '0')),
        cash: toMoney(money(financeRes.cash?.amount ?? '0')),
      }
    : {
        available: false,
        revenue: toMoney(money('0')),
        expenses: toMoney(money('0')),
        profit: toMoney(money('0')),
        cash: toMoney(money('0')),
      };
  const prevFinanceRevenue = toMoney(money(prevMonthFinance?.revenue ?? '0'));
  const prevFinanceExpenses = toMoney(money(prevMonthFinance?.costs ?? '0'));
  // months entries represent full calendar months; cash and profit follow finance.overview's this_month bounds as of range.to.
  const financeFrom = currentMonthRange.from;
  const financeTo = currentMonthRange.to;
  const financePrevFrom = prevMonthRange.from;
  const financePrevTo = prevMonthRange.to;
  const snapshotFrom = financeRes?.from ?? currentMonthRange.from;
  const snapshotTo = financeRes?.to ?? range.to;
  let snapshotPrevFrom = financeRes?.previousFrom ?? prevMonthRange.from;
  let snapshotPrevTo = financeRes?.previousTo ?? prevMonthRange.to;
  // When a completed month is shorter than the month before it (e.g., Nov vs Oct, Feb vs Jan),
  // finance.overview's this_month comparison truncates previousTo to the same day number.
  // Align previous profit with months[] and fetch previous month-end cash balance directly so month-end entries are not dropped.
  let prevFinanceProfit = toMoney(money(financeRes?.profit?.previous ?? prevMonthFinance?.profit ?? '0'));
  let prevFinanceCash = toMoney(money(financeRes?.cash?.previous ?? '0'));
  if (
    financeRes !== null &&
    range.to === currentMonthRange.to &&
    today >= currentMonthRange.to &&
    snapshotPrevTo < prevMonthRange.to
  ) {
    prevFinanceProfit = toMoney(money(prevMonthFinance?.profit ?? financeRes.profit?.previous ?? '0'));
    const prevMonthEndFinanceRes = await safeQuery<FinanceOverviewShape>(ctx, 'finance.overview', {
      range: 'this_month',
      asOf: prevMonthRange.to,
    });
    if (prevMonthEndFinanceRes !== null) {
      prevFinanceCash = toMoney(money(prevMonthEndFinanceRes.cash?.amount ?? financeRes.cash?.previous ?? '0'));
      snapshotPrevFrom = prevMonthRange.from;
      snapshotPrevTo = prevMonthRange.to;
    }
  }
  const isFuturePeriod = range.from > today;
  // finance.overview.months[] always holds full calendar months; withhold % deltas on incomplete or future months so partial/empty activity never compares against a full prior month.
  const isIncompleteFinanceMonth = snapshotTo < financeTo || today < financeTo;
  const withholdDeltaPct = (delta: AnalyticsKpiDelta, shouldWithhold: boolean): AnalyticsKpiDelta =>
    shouldWithhold ? { ...delta, deltaPct: null } : delta;
  const financeRevenueDelta = withholdDeltaPct(
    computeKpiDelta(finance.revenue, prevFinanceRevenue),
    isIncompleteFinanceMonth || isFuturePeriod,
  );
  const financeExpensesDelta = withholdDeltaPct(
    computeKpiDelta(finance.expenses, prevFinanceExpenses),
    isIncompleteFinanceMonth || isFuturePeriod,
  );
  const financeProfitDelta = withholdDeltaPct(computeKpiDelta(finance.profit, prevFinanceProfit), isFuturePeriod);
  const financeCashDelta = withholdDeltaPct(computeKpiDelta(finance.cash, prevFinanceCash), isFuturePeriod);

  let crmAvailable = false;
  let crmTruncated = false;
  let crmCursor: CrmDealCursorShape | null = null;
  let openDealsCount = 0;
  let wonDealsCount = 0;
  let wonInPeriodCount = 0;
  let wonInPrevPeriodCount = 0;
  const pipelineAmounts: string[] = [];
  const wonAmounts: string[] = [];
  const wonInPeriodAmounts: string[] = [];
  const wonInPrevPeriodAmounts: string[] = [];
  for (let page = 0; page < MAX_CRM_DEAL_PAGES; page += 1) {
    const crmRes: CrmDealPageShape | null = await safeQuery<CrmDealPageShape>(
      ctx,
      'crm.deal.list',
      crmCursor ? { cursor: crmCursor } : {},
    );
    if (crmRes === null) break;
    crmAvailable = true;
    for (const deal of crmRes.items ?? []) {
      // Deal counts are currency-independent; only monetary sums filter to orgCurrency so currencies are never mixed (#11193).
      const dealCurrency = (deal.currency ?? orgCurrency).trim().toUpperCase();
      const amount = deal.amount ?? '0';
      if (deal.stageKind === 'open') {
        openDealsCount += 1;
        if (dealCurrency === orgCurrency) pipelineAmounts.push(amount);
      } else if (deal.stageKind === 'won') {
        wonDealsCount += 1;
        if (dealCurrency === orgCurrency) wonAmounts.push(amount);
        if (deal.closedAt) {
          const closedMs = Date.parse(deal.closedAt);
          if (Number.isFinite(closedMs)) {
            const closedDate = dateInTimeZone(timeZone, closedMs);
            if (closedDate >= range.from && closedDate <= range.to) {
              wonInPeriodCount += 1;
              if (dealCurrency === orgCurrency) wonInPeriodAmounts.push(amount);
            } else if (closedDate >= prevRange.from && closedDate <= prevRange.to) {
              wonInPrevPeriodCount += 1;
              if (dealCurrency === orgCurrency) wonInPrevPeriodAmounts.push(amount);
            }
          }
        }
      }
    }
    if (!crmRes.next) {
      crmCursor = null;
      break;
    }
    crmCursor = crmRes.next;
    if (page === MAX_CRM_DEAL_PAGES - 1) {
      crmTruncated = true;
    }
  }
  const crm = {
    available: crmAvailable,
    openDealsCount,
    wonDealsCount,
    pipelineAmount: toMoney(sum(pipelineAmounts)),
    wonAmount: toMoney(sum(wonAmounts)),
  };

  const adsAccountsRes = await safeQuery<AdsAccountItemShape[]>(ctx, 'ads.account.list', {});
  const allAdAccounts = Array.isArray(adsAccountsRes) ? adsAccountsRes : [];
  // Filter to orgCurrency before slicing so mixed-currency orgs do not silently lose matching-currency accounts.
  const matchingAdAccounts = allAdAccounts
    .filter((account) => (account.currency ?? orgCurrency).trim().toUpperCase() === orgCurrency)
    .slice(0, MAX_ADS_ACCOUNTS_SAMPLE);
  const adSpendParts: string[] = [];
  const prevAdSpendParts: string[] = [];
  // Fetch each period separately via total.spend (summed unrounded in SQL/decimal.js and rounded once per currency)
  // so fractional spend across multiple days never drifts from the Ads screen total.
  for (const account of matchingAdAccounts) {
    const spendRes = await safeQuery<AdsSpendSummaryShape>(ctx, 'ads.spend.summary', {
      adAccountId: account.id,
      from: range.from,
      to: range.to,
    });
    if (spendRes?.total?.spend) {
      adSpendParts.push(spendRes.total.spend);
    }
    const prevSpendRes = await safeQuery<AdsSpendSummaryShape>(ctx, 'ads.spend.summary', {
      adAccountId: account.id,
      from: prevRange.from,
      to: prevRange.to,
    });
    if (prevSpendRes?.total?.spend) {
      prevAdSpendParts.push(prevSpendRes.total.spend);
    }
  }
  const adSpend = toMoney(sum(adSpendParts));
  const prevAdSpend = toMoney(sum(prevAdSpendParts));
  const spendDecimal = money(adSpend);
  const prevSpendDecimal = money(prevAdSpend);
  const sameCurrentFinanceMarketingWindow =
    financeFrom === range.from && financeTo === range.to;
  // Require an exact completed full-month match so custom or cross-month ranges never divide full-month revenue by partial-range spend (#13916).
  const blendedRoas =
    finance.available &&
    !isIncompleteFinanceMonth &&
    !isFuturePeriod &&
    sameCurrentFinanceMarketingWindow &&
    spendDecimal.gt(0)
      ? money(finance.revenue).div(spendDecimal).toDecimalPlaces(2).toFixed()
      : null;
  const sameFinanceMarketingWindow =
    sameCurrentFinanceMarketingWindow &&
    financePrevFrom === prevRange.from &&
    financePrevTo === prevRange.to;
  const prevBlendedRoas =
    finance.available && !isIncompleteFinanceMonth && !isFuturePeriod && sameFinanceMarketingWindow && prevSpendDecimal.gt(0)
      ? money(prevFinanceRevenue).div(prevSpendDecimal).toDecimalPlaces(2).toFixed()
      : null;

  const marketing = {
    available: adsAccountsRes !== null,
    adAccountsCount: allAdAccounts.length,
    adSpend,
    blendedRoas,
  };

  const rawWonDealsCountDelta = computeKpiDelta(String(wonInPeriodCount), String(wonInPrevPeriodCount), 0);
  const rawWonAmountDelta = computeKpiDelta(toMoney(sum(wonInPeriodAmounts)), toMoney(sum(wonInPrevPeriodAmounts)));
  const comparison: AnalyticsOverviewComparison = {
    timeZone,
    previousFrom: prevRange.from,
    previousTo: prevRange.to,
    finance: {
      available: finance.available,
      from: financeFrom,
      to: financeTo,
      previousFrom: financePrevFrom,
      previousTo: financePrevTo,
      snapshotFrom,
      snapshotTo,
      snapshotPreviousFrom: snapshotPrevFrom,
      snapshotPreviousTo: snapshotPrevTo,
      revenue: financeRevenueDelta,
      expenses: financeExpensesDelta,
      profit: financeProfitDelta,
      cash: financeCashDelta,
    },
    marketing: {
      available: marketing.available,
      from: range.from,
      to: range.to,
      previousFrom: prevRange.from,
      previousTo: prevRange.to,
      adSpend: withholdDeltaPct(computeKpiDelta(adSpend, prevAdSpend), isFuturePeriod),
      blendedRoas:
        blendedRoas !== null && prevBlendedRoas !== null ? computeKpiDelta(blendedRoas, prevBlendedRoas, 2) : null,
    },
    crm: {
      available: crm.available,
      from: range.from,
      to: range.to,
      previousFrom: prevRange.from,
      previousTo: prevRange.to,
      wonDealsCount: withholdDeltaPct(rawWonDealsCountDelta, crmTruncated || isFuturePeriod),
      wonAmount: withholdDeltaPct(rawWonAmountDelta, crmTruncated || isFuturePeriod),
      truncated: crmTruncated,
    },
  };

  return {
    currencyCode: orgCurrency,
    sources: {
      total: Number(sourceStats?.total ?? '0'),
      active: Number(sourceStats?.active ?? '0'),
    },
    finance,
    crm,
    marketing,
    alerts: {
      unacknowledgedCount: Number(alertStats?.unacknowledged ?? '0'),
    },
    comparison,
  };
}

export const analyticsOverviewGet = defineCommand({
  name: 'analytics.overview.get',
  input: zAnalyticsOverviewGetInput,
  risk: 'R0',
  sideEffect: 'none',
  access: ALL,
  handler: async (ctx, input): Promise<AnalyticsOverviewView> => {
    const timeZone = resolveTimeZone(input.timeZone);
    const today = dateInTimeZone(timeZone, ctx.now.getTime());
    const month = input.month ?? today.slice(0, 7);
    const { range, prevRange } = monthToDateRanges(month, today);
    const kpis = await loadCrossAppKpis(ctx, range, month, prevRange, timeZone, today);

    return {
      month,
      currencyCode: kpis.currencyCode,
      sources: kpis.sources,
      finance: kpis.finance,
      crm: kpis.crm,
      marketing: {
        available: kpis.marketing.available,
        adAccountsCount: kpis.marketing.adAccountsCount,
        adSpend: kpis.marketing.adSpend,
      },
      alerts: kpis.alerts,
      comparison: kpis.comparison,
    };
  },
});

export const analyticsOverviewSeries = defineQuery({
  name: 'analytics.overview.series',
  input: zAnalyticsOverviewSeriesInput,
  access: ALL,
  handler: async (ctx, input): Promise<AnalyticsOverviewSeriesView> => {
    const timeZone = resolveTimeZone(input.timeZone);
    const today = dateInTimeZone(timeZone, Date.now());
    const to = input.to ?? (input.from && input.from > today ? input.from : today);
    const from = input.from ?? addUtcDays(to, -(DEFAULT_SERIES_WINDOW_DAYS - 1));

    if (!isValidIsoDate(from) || !isValidIsoDate(to)) {
      throw new DomainError('VALIDATION', 400, 'Date bounds must be valid YYYY-MM-DD calendar dates');
    }
    if (from > to) {
      throw new DomainError('VALIDATION', 400, 'Start date must be on or before end date');
    }
    if (inclusiveDayCount(from, to) > ANALYTICS_SERIES_MAX_DAYS) {
      throw new DomainError(
        'VALIDATION',
        400,
        `Date range cannot exceed ${ANALYTICS_SERIES_MAX_DAYS} days`,
      );
    }

    let seriesQuery = ctx.trx
      .selectFrom('ludy_analytics.metric_daily')
      .select([
        sql<string>`to_char(metric_date, 'YYYY-MM-DD')`.as('metric_date'),
        'metric_key',
        'currency_code',
        sql<string>`sum(value_numeric)::text`.as('value_sum'),
        sql<string>`sum(sample_count)::text`.as('sample_sum'),
        sql<string>`count(*)::text`.as('row_count'),
      ])
      .where('org_id', '=', ctx.orgId)
      .where('metric_date', '>=', from)
      .where('metric_date', '<=', to);

    if (input.sourceId !== undefined) {
      seriesQuery = seriesQuery.where('source_id', '=', input.sourceId);
    }
    if (input.metricKey !== undefined) {
      seriesQuery = seriesQuery.where('metric_key', '=', input.metricKey);
    }

    const rows = await seriesQuery
      .groupBy(['metric_date', 'metric_key', 'currency_code'])
      .orderBy('metric_date', 'asc')
      .orderBy('metric_key', 'asc')
      .limit(MAX_SERIES_POINTS)
      .execute();
    const series: AnalyticsDailyMetricPoint[] = rows.map((row) => ({
      date: row.metric_date,
      metricKey: row.metric_key,
      currencyCode: row.currency_code,
      value: money(row.value_sum).toDecimalPlaces(6).toFixed(),
      sampleCount: Number(row.sample_sum ?? '0'),
      rowCount: Number(row.row_count ?? '0'),
    }));
    const metricKeys = [...new Set(series.map((point) => point.metricKey))].sort();

    // Callers that only need historical series points (such as previous-period chart comparisons) pass includeKpis: false
    // to skip redundant cross-app KPI queries (#13910).
    if (input.includeKpis === false) {
      const zeroMoney = toMoney(money('0'));
      return {
        from,
        to,
        currencyCode: DEFAULT_CURRENCY,
        sources: { total: 0, active: 0 },
        finance: {
          available: false,
          revenue: zeroMoney,
          expenses: zeroMoney,
          profit: zeroMoney,
          cash: zeroMoney,
        },
        crm: {
          available: false,
          openDealsCount: 0,
          wonDealsCount: 0,
          pipelineAmount: zeroMoney,
          wonAmount: zeroMoney,
        },
        marketing: {
          available: false,
          adAccountsCount: 0,
          adSpend: zeroMoney,
          blendedRoas: null,
        },
        alerts: { unacknowledgedCount: 0 },
        metricKeys,
        series,
      };
    }

    const isIncompleteSeriesMonth = isFullCalendarMonthRange(from, to) && today >= from && today < to;
    const isPartialFutureEndRange = !isIncompleteSeriesMonth && from <= today && today < to;
    const kpiBounds = isIncompleteSeriesMonth
      ? monthToDateRanges(from.slice(0, 7), today)
      : isPartialFutureEndRange
        ? { range: { from, to: today }, prevRange: previousPeriodRange(from, today) }
        : { range: { from, to }, prevRange: previousPeriodRange(from, to) };
    const kpis = await loadCrossAppKpis(
      ctx,
      kpiBounds.range,
      kpiBounds.range.to.slice(0, 7),
      kpiBounds.prevRange,
      timeZone,
      today,
    );

    return {
      from,
      to,
      currencyCode: kpis.currencyCode,
      sources: kpis.sources,
      finance: kpis.finance,
      crm: kpis.crm,
      marketing: kpis.marketing,
      alerts: kpis.alerts,
      metricKeys,
      series,
      comparison: kpis.comparison,
    };
  },
});

export const overviewCommands = [analyticsOverviewGet];
export const overviewQueries = [analyticsOverviewSeries];
