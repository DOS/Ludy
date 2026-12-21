// SPDX-License-Identifier: AGPL-3.0-only
// Analytics V1 Wave 1: zero-setup cross-app Executive Overview command (#9060) and bounded daily rollup series query (#9127).
// Reads Finance, CRM, and Marketing summaries strictly through ctx.query(...) (never cross-module SQL, plan section 5.4)
// and formats all monetary totals as decimal strings via @ludy/l10n-vn money helpers.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  ANALYTICS_SERIES_MAX_DAYS,
  vietnamToday,
  zAnalyticsOverviewGetInput,
  zAnalyticsOverviewSeriesInput,
  type AnalyticsDailyMetricPoint,
  type AnalyticsOverviewSeriesView,
  type AnalyticsOverviewView,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money, sum, toMoney } from '@ludy/l10n-vn';
import { isValidIsoDate } from './metrics.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const DEFAULT_CURRENCY = 'VND';
const DEFAULT_SERIES_WINDOW_DAYS = 30;
const MAX_ADS_ACCOUNTS_SAMPLE = 25;
const MAX_SERIES_POINTS = ANALYTICS_SERIES_MAX_DAYS * 20;

interface FinanceOverviewShape {
  cash?: { amount?: string };
  profit?: { amount?: string };
  months?: Array<{
    month?: string;
    revenue?: string;
    costs?: string;
    profit?: string;
  }>;
}

interface CrmDealPageShape {
  items?: Array<{
    stageKind?: string;
    amount?: string | null;
    currency?: string | null;
  }>;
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
  sources: { total: number; active: number };
  finance: { available: boolean; revenue: string; expenses: string; profit: string; cash: string };
  crm: { available: boolean; openDealsCount: number; wonDealsCount: number; pipelineAmount: string; wonAmount: string };
  marketing: { available: boolean; adAccountsCount: number; adSpend: string; blendedRoas: string | null };
  alerts: { unacknowledgedCount: number };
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
): Promise<CrossAppKpis> {
  const [sourceStats, alertStats] = await Promise.all([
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
  const currentMonthFinance = financeRes?.months?.find((entry) => entry.month === month);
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

  const crmRes = await safeQuery<CrmDealPageShape>(ctx, 'crm.deal.list', {});
  let openDealsCount = 0;
  let wonDealsCount = 0;
  const pipelineAmounts: string[] = [];
  const wonAmounts: string[] = [];
  if (crmRes?.items) {
    for (const deal of crmRes.items) {
      // Deal counts are currency-independent; only monetary sums filter to DEFAULT_CURRENCY (VND) so currencies are never mixed (#11193).
      const dealCurrency = (deal.currency ?? DEFAULT_CURRENCY).trim().toUpperCase();
      const amount = deal.amount ?? '0';
      if (deal.stageKind === 'open') {
        openDealsCount += 1;
        if (dealCurrency === DEFAULT_CURRENCY) pipelineAmounts.push(amount);
      } else if (deal.stageKind === 'won') {
        wonDealsCount += 1;
        if (dealCurrency === DEFAULT_CURRENCY) wonAmounts.push(amount);
      }
    }
  }
  const crm = {
    available: crmRes !== null,
    openDealsCount,
    wonDealsCount,
    pipelineAmount: toMoney(sum(pipelineAmounts)),
    wonAmount: toMoney(sum(wonAmounts)),
  };

  const adsAccountsRes = await safeQuery<AdsAccountItemShape[]>(ctx, 'ads.account.list', {});
  const allAdAccounts = Array.isArray(adsAccountsRes) ? adsAccountsRes : [];
  const adAccounts = allAdAccounts.slice(0, MAX_ADS_ACCOUNTS_SAMPLE);
  const adSpendParts: string[] = [];
  for (const account of adAccounts) {
    // Overview reports totals in DEFAULT_CURRENCY (VND); skip non-VND accounts rather than mixing raw currencies.
    const accountCurrency = (account.currency ?? DEFAULT_CURRENCY).trim().toUpperCase();
    if (accountCurrency !== DEFAULT_CURRENCY) continue;
    const spendRes = await safeQuery<AdsSpendSummaryShape>(ctx, 'ads.spend.summary', {
      adAccountId: account.id,
      from: range.from,
      to: range.to,
    });
    if (spendRes?.total?.spend) {
      adSpendParts.push(spendRes.total.spend);
    }
  }
  const adSpend = toMoney(sum(adSpendParts));
  const spendDecimal = money(adSpend);
  const blendedRoas = spendDecimal.gt(0)
    ? money(finance.revenue).div(spendDecimal).toDecimalPlaces(2).toFixed()
    : null;

  const marketing = {
    available: adsAccountsRes !== null,
    adAccountsCount: allAdAccounts.length,
    adSpend,
    blendedRoas,
  };

  return {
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
  };
}

export const analyticsOverviewGet = defineCommand({
  name: 'analytics.overview.get',
  input: zAnalyticsOverviewGetInput,
  risk: 'R0',
  sideEffect: 'none',
  access: ALL,
  handler: async (ctx, input): Promise<AnalyticsOverviewView> => {
    const month = input.month ?? vietnamToday(ctx.now).slice(0, 7);
    const range = monthRange(month);
    const kpis = await loadCrossAppKpis(ctx, range, month);

    return {
      month,
      currencyCode: DEFAULT_CURRENCY,
      sources: kpis.sources,
      finance: kpis.finance,
      crm: kpis.crm,
      marketing: {
        available: kpis.marketing.available,
        adAccountsCount: kpis.marketing.adAccountsCount,
        adSpend: kpis.marketing.adSpend,
      },
      alerts: kpis.alerts,
    };
  },
});

export const analyticsOverviewSeries = defineQuery({
  name: 'analytics.overview.series',
  input: zAnalyticsOverviewSeriesInput,
  access: ALL,
  handler: async (ctx, input): Promise<AnalyticsOverviewSeriesView> => {
    const today = vietnamToday(new Date());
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
    const kpis = await loadCrossAppKpis(ctx, { from, to }, to.slice(0, 7));

    const series: AnalyticsDailyMetricPoint[] = rows.map((row) => ({
      date: row.metric_date,
      metricKey: row.metric_key,
      currencyCode: row.currency_code,
      value: money(row.value_sum).toDecimalPlaces(6).toFixed(),
      sampleCount: Number(row.sample_sum ?? '0'),
      rowCount: Number(row.row_count ?? '0'),
    }));
    const metricKeys = [...new Set(series.map((point) => point.metricKey))].sort();

    return {
      from,
      to,
      currencyCode: DEFAULT_CURRENCY,
      sources: kpis.sources,
      finance: kpis.finance,
      crm: kpis.crm,
      marketing: kpis.marketing,
      alerts: kpis.alerts,
      metricKeys,
      series,
    };
  },
});

export const overviewCommands = [analyticsOverviewGet];
export const overviewQueries = [analyticsOverviewSeries];
