// SPDX-License-Identifier: AGPL-3.0-only
// Read-only monthly attribution of ad spend into Ludy-managed vs external campaigns (#7749, ADR-0027).
// Joins `ludy_ads.ad_spend_day` (campaign level) with Ludy's launch ledger (`ludy_ads.ad_object` + `ludy_ads.ad_launch`)
// on `(org_id, ad_account_id, external_object_id)` using an EXISTS semi-join so each spend row is counted at most once.
// Pure open-source attribution: zero billing, charging, or DOS Cloud dependencies. Money sums use decimal.js exclusively.
import { Decimal } from 'decimal.js';
import { sql } from 'kysely';
import {
  ADS_MANAGED_SPEND_MONTH_PATTERN,
  zAdsManagedSpendInput,
  type AdsManagedSpendCurrency,
  type AdsManagedSpendInput,
  type AdsManagedSpendSummary,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { spendText } from './domain.ts';

const ALL = ['owner', 'admin', 'member', 'viewer'] as const;

export interface ManagedSpendRow {
  adAccountId: string;
  externalCampaignId: string;
  currency: string;
  spend: string;
  isLudyManaged: boolean;
}

interface CurrencyBucket {
  managed: Decimal;
  external: Decimal;
  managedCampaigns: Set<string>;
  externalCampaigns: Set<string>;
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

// Validates `YYYY-MM` strictly, defaulting to the current UTC month when omitted.
export function resolveManagedSpendMonth(month?: string, now: Date = new Date()): string {
  if (month === undefined) {
    return `${String(now.getUTCFullYear()).padStart(4, '0')}-${pad2(now.getUTCMonth() + 1)}`;
  }
  if (!ADS_MANAGED_SPEND_MONTH_PATTERN.test(month)) {
    throw new DomainError('ADS_MONTH_INVALID', 422, 'Tháng không hợp lệ (định dạng YYYY-MM)');
  }
  return month;
}

// First and last calendar day (inclusive) of a validated `YYYY-MM` month.
export function managedSpendMonthRange(month: string): { from: string; to: string } {
  const valid = resolveManagedSpendMonth(month);
  const [year, m] = valid.split('-').map(Number) as [number, number];
  const lastDay = new Date(Date.UTC(year, m, 0)).getUTCDate();
  return {
    from: `${valid}-01`,
    to: `${valid}-${pad2(lastDay)}`,
  };
}

// Pure deterministic monthly aggregation by currency using decimal.js (never JS floats).
export function aggregateManagedSpend(month: string, rows: readonly ManagedSpendRow[]): AdsManagedSpendSummary {
  const validMonth = resolveManagedSpendMonth(month);
  const byCurrency = new Map<string, CurrencyBucket>();

  for (const row of rows) {
    const currency = row.currency.trim().toUpperCase();
    let bucket = byCurrency.get(currency);
    if (!bucket) {
      bucket = {
        managed: new Decimal(0),
        external: new Decimal(0),
        managedCampaigns: new Set<string>(),
        externalCampaigns: new Set<string>(),
      };
      byCurrency.set(currency, bucket);
    }
    const campaignKey = `${row.adAccountId}:${row.externalCampaignId}`;
    if (row.isLudyManaged) {
      bucket.managed = bucket.managed.plus(row.spend);
      bucket.managedCampaigns.add(campaignKey);
    } else {
      bucket.external = bucket.external.plus(row.spend);
      bucket.externalCampaigns.add(campaignKey);
    }
  }

  const currencies: AdsManagedSpendCurrency[] = [...byCurrency.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([currency, bucket]) => {
      const total = bucket.managed.plus(bucket.external);
      return {
        currency,
        ludyManagedSpend: spendText(bucket.managed, currency),
        externalSpend: spendText(bucket.external, currency),
        totalSpend: spendText(total, currency),
        managedCampaignCount: bucket.managedCampaigns.size,
        externalCampaignCount: bucket.externalCampaigns.size,
      };
    });

  return {
    month: validMonth,
    currencies,
  };
}

// Read-only DB query joining `ludy_ads.ad_spend_day` (campaign level) with Ludy's launch ledger
// (`ludy_ads.ad_object` joined to `ludy_ads.ad_launch`) for one calendar month, under org_id + RLS.
export async function loadManagedSpendSummary(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  input: AdsManagedSpendInput,
  now: Date = new Date(),
): Promise<AdsManagedSpendSummary> {
  const month = resolveManagedSpendMonth(input.month, now);
  const { from, to } = managedSpendMonthRange(month);

  if (input.adAccountId) {
    const account = await ctx.trx
      .selectFrom('ludy_ads.ad_account')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.adAccountId)
      .executeTakeFirst();
    if (!account) {
      throw new DomainError('ADS_ACCOUNT_NOT_FOUND', 404, 'Không tìm thấy tài khoản quảng cáo này');
    }
  }

  let query = ctx.trx
    .selectFrom('ludy_ads.ad_spend_day as d')
    .select([
      'd.ad_account_id',
      'd.external_object_id',
      'd.currency',
      sql<string>`pg_catalog.sum(d.spend)::text`.as('spend'),
      sql<boolean>`EXISTS (
        SELECT 1
        FROM ludy_ads.ad_object o
        INNER JOIN ludy_ads.ad_launch l
          ON l.org_id = o.org_id AND l.id = o.launch_id
        WHERE o.org_id = d.org_id
          AND o.ad_account_id = d.ad_account_id
          AND o.level = 'campaign'
          AND o.external_id = d.external_object_id
      )`.as('is_ludy_managed'),
    ])
    .where('d.org_id', '=', ctx.orgId)
    .where('d.level', '=', 'campaign')
    .where('d.day', '>=', from)
    .where('d.day', '<=', to);

  if (input.adAccountId) {
    query = query.where('d.ad_account_id', '=', input.adAccountId);
  }

  const rows = await query
    .groupBy(['d.org_id', 'd.ad_account_id', 'd.external_object_id', 'd.currency'])
    .orderBy('d.currency', 'asc')
    .orderBy('d.ad_account_id', 'asc')
    .orderBy('d.external_object_id', 'asc')
    .execute();

  return aggregateManagedSpend(
    month,
    rows.map((r) => ({
      adAccountId: r.ad_account_id,
      externalCampaignId: r.external_object_id,
      currency: r.currency,
      spend: r.spend,
      isLudyManaged: r.is_ludy_managed,
    })),
  );
}

export const adsManagedSpend = defineQuery({
  name: 'ads.spend.managed',
  input: zAdsManagedSpendInput,
  access: ALL,
  handler: async (ctx, input): Promise<AdsManagedSpendSummary> => loadManagedSpendSummary(ctx, input),
});

export const managedSpendQueries = [adsManagedSpend];
