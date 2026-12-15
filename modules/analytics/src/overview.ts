// SPDX-License-Identifier: AGPL-3.0-only
// Analytics V1 Wave 1 Slice 1: zero-setup cross-app Executive Overview command (issue #9060, docs/plan/analytics-v1.md).
// Reads Finance, CRM, and Marketing summaries strictly through ctx.query(...) (never cross-module SQL, plan section 5.4)
// and formats all monetary totals as decimal strings via @ludy/l10n-vn money helpers.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  vietnamToday,
  zAnalyticsOverviewGetInput,
  type AnalyticsOverviewView,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, type CommandContext } from '@ludy/kernel-runtime';
import { money, sum, toMoney } from '@ludy/l10n-vn';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const DEFAULT_CURRENCY = 'VND';
const MAX_CRM_DEALS_SAMPLE = 100;
const MAX_ADS_ACCOUNTS_SAMPLE = 25;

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
    status?: string;
    amount?: string | null;
  }>;
}

interface AdsAccountListShape {
  accounts?: Array<{
    id: string;
    currency?: string | null;
  }>;
}

interface AdsSpendSummaryShape {
  total?: {
    spend?: string;
  };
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

function isUnavailableModuleError(error: unknown): boolean {
  if (!(error instanceof DomainError)) return false;
  return error.code === 'MODULE_OFF' || error.code === 'UNKNOWN_QUERY' || error.code === 'FORBIDDEN' || error.code === 'NOT_FOUND';
}

async function safeQuery<T>(ctx: CommandContext, name: string, input: Record<string, unknown>): Promise<T | null> {
  try {
    return (await ctx.query(name, input)) as T;
  } catch (error) {
    if (isUnavailableModuleError(error)) return null;
    throw error;
  }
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

    const crmRes = await safeQuery<CrmDealPageShape>(ctx, 'crm.deal.list', { limit: MAX_CRM_DEALS_SAMPLE });
    let openDealsCount = 0;
    let wonDealsCount = 0;
    const pipelineAmounts: string[] = [];
    const wonAmounts: string[] = [];
    if (crmRes?.items) {
      for (const deal of crmRes.items) {
        const amount = deal.amount ?? '0';
        if (deal.status === 'open') {
          openDealsCount += 1;
          pipelineAmounts.push(amount);
        } else if (deal.status === 'won') {
          wonDealsCount += 1;
          wonAmounts.push(amount);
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

    const adsAccountsRes = await safeQuery<AdsAccountListShape>(ctx, 'ads.account.list', {});
    const adAccounts = adsAccountsRes?.accounts?.slice(0, MAX_ADS_ACCOUNTS_SAMPLE) ?? [];
    const adSpendParts: string[] = [];
    for (const account of adAccounts) {
      const spendRes = await safeQuery<AdsSpendSummaryShape>(ctx, 'ads.spend.summary', {
        adAccountId: account.id,
        from: range.from,
        to: range.to,
      });
      if (spendRes?.total?.spend) {
        adSpendParts.push(spendRes.total.spend);
      }
    }
    const marketing = {
      available: adsAccountsRes !== null,
      adAccountsCount: adAccounts.length,
      adSpend: toMoney(sum(adSpendParts)),
    };

    return {
      month,
      currencyCode: DEFAULT_CURRENCY,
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
  },
});

export const overviewCommands = [analyticsOverviewGet];
