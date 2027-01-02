// SPDX-License-Identifier: AGPL-3.0-only
// Meta Click-to-Message ad attribution report (#6825, owner decision 2026-12-06): joins the org's Meta ad spend
// and campaign objects (`ludy_ads.ad_account`, `ad_object`, `ad_spend_day`) with inbound Click-to-Message
// conversations (`ludy_kernel.conversation.referral_ad_id`) and won deals read through `ctx.query('crm.signals.won_deals')`
// (never cross-module SQL). Inbound only: zero conversion events or data are sent back to Meta.
//
// Money and costs: every sum and division goes through `decimal.js` (`spendText` / `costPerResult`); costs are
// decimal strings in the account's own currency, `null` when the denominator is zero. Account and campaign names
// come from external platforms: every name is scrubbed to one plain line and fallback account numbers are stripped;
// the report carries `tainted: true`. Works with AI off for owners and admins (`ads.attribution.report`).
import { Decimal } from 'decimal.js';
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  ADS_ATTRIBUTION_MAX_DAYS,
  ADS_ATTRIBUTION_UNLINKED_ADS_MAX,
  isTimeZone,
  plainLine,
  vietnamToday,
  zAdsAttributionInput,
  type AdsAttributionCampaign,
  type AdsAttributionInput,
  type AdsAttributionReport,
  type AdsAttributionUnlinkedAd,
  type CrmWonDealSignal,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { addDays, costPerResult, spendText, todayIn } from './domain.ts';

const ADMINS: readonly MemberRole[] = ['owner', 'admin'];
const META_PROVIDERS = ['meta_ads', 'sandbox_ads'] as const;
const DEFAULT_ATTRIBUTION_TIME_ZONE = 'Asia/Ho_Chi_Minh';
const NAME_MAX = 200;
const FALLBACK_NAME = /^(Meta ad account|Google Ads account|TikTok ad account)\s+\S+/i;
const accountNameLine = (value: string): string => plainLine(plainLine(value, NAME_MAX).replace(FALLBACK_NAME, '$1'), NAME_MAX);

interface CampaignBucket {
  adAccountId: string;
  adAccountName: string;
  launchId: string | null;
  campaignExternalId: string;
  campaignName: string;
  currency: string | null;
  spend: Decimal;
  conversations: number;
  wonDeals: number;
  wonAmount: Decimal;
}

interface UnlinkedBucket {
  referralAdId: string;
  conversations: number;
  wonDeals: number;
  wonAmount: Decimal;
}

const NUMERIC_OFFSET_TZ_RE = /^(?:[+-]|(?:GMT|UTC)[+-])/i;

function resolveAttributionTimeZone(accounts: ReadonlyArray<{ time_zone: string | null }>): string {
  const zones = new Set(
    accounts.map((a) => {
      const tz = a.time_zone?.trim() ?? '';
      return tz && isTimeZone(tz) && !NUMERIC_OFFSET_TZ_RE.test(tz) ? tz : DEFAULT_ATTRIBUTION_TIME_ZONE;
    }),
  );
  if (zones.size === 1) {
    const [only] = zones;
    if (only) return only;
  }
  return DEFAULT_ATTRIBUTION_TIME_ZONE;
}

async function readWonDeals(ctx: QueryContext, timeZone: string): Promise<{ crmAvailable: boolean; deals: CrmWonDealSignal[] }> {
  if (!ctx.installed('crm')) return { crmAvailable: false, deals: [] };
  try {
    const payload = timeZone === DEFAULT_ATTRIBUTION_TIME_ZONE ? {} : { timeZone };
    const res = await ctx.query<CrmWonDealSignal[]>('crm.signals.won_deals', payload);
    if (res.status !== 'ok') return { crmAvailable: false, deals: [] };
    return { crmAvailable: true, deals: res.value };
  } catch (error) {
    if (error instanceof DomainError && (error.code === 'MODULE_DISABLED' || error.code === 'APP_DISABLED')) {
      return { crmAvailable: false, deals: [] };
    }
    throw error;
  }
}

// Resolves the inclusive attribution date range, defaulting `to` to today in the resolved time zone (default Vietnam UTC+7).
export function resolveAttributionRange(
  input: Pick<AdsAttributionInput, 'from' | 'to'>,
  now: Date = new Date(),
  timeZone: string = DEFAULT_ATTRIBUTION_TIME_ZONE,
): { from: string; to: string } {
  const to = input.to ?? (timeZone === DEFAULT_ATTRIBUTION_TIME_ZONE ? vietnamToday(now) : todayIn(timeZone, now));
  const from = input.from ?? addDays(to, -29);
  if (from > to || (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 >= ADS_ATTRIBUTION_MAX_DAYS) {
    throw new DomainError('ADS_RANGE_INVALID', 422, `Chỉ xem được tối đa ${ADS_ATTRIBUTION_MAX_DAYS} ngày một lần`);
  }
  return { from, to };
}

export async function loadMetaAttribution(ctx: QueryContext, input: AdsAttributionInput, now: Date = new Date()): Promise<AdsAttributionReport> {
  if (input.from && input.to) {
    resolveAttributionRange(input, now);
  }

  if (input.adAccountId) {
    const exists = await ctx.trx
      .selectFrom('ludy_ads.ad_account')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.adAccountId)
      .executeTakeFirst();
    if (!exists) throw new DomainError('ADS_ACCOUNT_NOT_FOUND', 404, 'Không tìm thấy tài khoản quảng cáo này');
  }

  let accountsQuery = ctx.trx
    .selectFrom('ludy_ads.ad_account')
    .select(['id', 'name', 'currency', 'provider', 'time_zone'])
    .where('org_id', '=', ctx.orgId)
    .where('provider', 'in', [...META_PROVIDERS]);
  if (input.adAccountId) {
    accountsQuery = accountsQuery.where('id', '=', input.adAccountId);
  }
  const accountRows = await accountsQuery.orderBy('name').orderBy('id').execute();
  const attributionTimeZone = resolveAttributionTimeZone(accountRows);
  const { from, to } = resolveAttributionRange(input, now, attributionTimeZone);
  const accountById = new Map(accountRows.map((a) => [a.id, a]));
  const accountIds = accountRows.map((a) => a.id);

  // Map Meta ad external_id -> campaign via ad_object (joined by launch_id within the org).
  const adToCampaign = new Map<string, { adAccountId: string; launchId: string; campaignExternalId: string; campaignName: string }>();
  const campaignBuckets = new Map<string, CampaignBucket>();
  const campaignKey = (adAccountId: string, campaignExternalId: string): string => `${adAccountId}:${campaignExternalId}`;

  if (accountIds.length > 0) {
    const objectRows = await ctx.trx
      .selectFrom('ludy_ads.ad_object')
      .select(['ad_account_id', 'launch_id', 'level', 'external_id', 'name'])
      .where('org_id', '=', ctx.orgId)
      .where('ad_account_id', 'in', accountIds)
      .where('level', 'in', ['campaign', 'ad'])
      .execute();

    const campaignByLaunch = new Map<string, { adAccountId: string; launchId: string; externalId: string; name: string }>();
    for (const row of objectRows) {
      if (row.level === 'campaign') {
        campaignByLaunch.set(row.launch_id, {
          adAccountId: row.ad_account_id,
          launchId: row.launch_id,
          externalId: row.external_id,
          name: row.name,
        });
      }
    }
    for (const row of objectRows) {
      if (row.level !== 'ad') continue;
      const camp = campaignByLaunch.get(row.launch_id);
      if (!camp) continue;
      adToCampaign.set(row.external_id, {
        adAccountId: camp.adAccountId,
        launchId: camp.launchId,
        campaignExternalId: camp.externalId,
        campaignName: camp.name,
      });
    }

    const spendRows = await ctx.trx
      .selectFrom('ludy_ads.ad_spend_day as d')
      .select([
        'd.ad_account_id',
        'd.external_object_id',
        sql<string>`(pg_catalog.array_agg(d.object_name ORDER BY d.day DESC))[1]`.as('name'),
        sql<string>`(pg_catalog.array_agg(d.currency ORDER BY d.day DESC))[1]`.as('currency'),
        sql<string>`pg_catalog.sum(d.spend)::text`.as('spend'),
      ])
      .where('d.org_id', '=', ctx.orgId)
      .where('d.ad_account_id', 'in', accountIds)
      .where('d.level', '=', 'campaign')
      .where('d.day', '>=', from)
      .where('d.day', '<=', to)
      .groupBy(['d.ad_account_id', 'd.external_object_id'])
      .execute();

    // Map campaignExternalId -> launchId if a Ludy launch owns that campaign.
    const launchByCampaign = new Map<string, string>();
    for (const camp of campaignByLaunch.values()) {
      launchByCampaign.set(campaignKey(camp.adAccountId, camp.externalId), camp.launchId);
    }

    for (const r of spendRows) {
      const acc = accountById.get(r.ad_account_id);
      if (!acc) continue;
      const key = campaignKey(r.ad_account_id, r.external_object_id);
      campaignBuckets.set(key, {
        adAccountId: r.ad_account_id,
        adAccountName: accountNameLine(acc.name),
        launchId: launchByCampaign.get(key) ?? null,
        campaignExternalId: plainLine(r.external_object_id, NAME_MAX),
        campaignName: plainLine(r.name, NAME_MAX),
        currency: r.currency ?? acc.currency,
        spend: new Decimal(r.spend),
        conversations: 0,
        wonDeals: 0,
        wonAmount: new Decimal(0),
      });
    }
  }

  // Read attributed conversations in the window (org-scoped under RLS; ids and dates only, never customer text).
  const { rows: convRows } = await sql<{
    id: string;
    referral_ad_id: string;
    party_id: string | null;
    opened_on: string;
    opened_at: Date;
  }>`
    SELECT c.id, c.referral_ad_id, c.party_id,
           pg_catalog.to_char((c.opened_at AT TIME ZONE ${attributionTimeZone}::text)::date, 'YYYY-MM-DD') AS opened_on,
           c.opened_at
    FROM ludy_kernel.conversation c
    WHERE c.org_id = ${ctx.orgId}::uuid
      AND c.referral_ad_id IS NOT NULL
      AND (c.opened_at AT TIME ZONE ${attributionTimeZone}::text)::date >= ${from}::date
      AND (c.opened_at AT TIME ZONE ${attributionTimeZone}::text)::date <= ${to}::date
    ORDER BY c.opened_at DESC, c.id DESC`.execute(ctx.trx);

  const ensureCampaignBucket = (mapped: { adAccountId: string; launchId: string; campaignExternalId: string; campaignName: string }): CampaignBucket | null => {
    const key = campaignKey(mapped.adAccountId, mapped.campaignExternalId);
    let bucket = campaignBuckets.get(key);
    if (!bucket) {
      const acc = accountById.get(mapped.adAccountId);
      if (!acc) return null;
      bucket = {
        adAccountId: mapped.adAccountId,
        adAccountName: accountNameLine(acc.name),
        launchId: mapped.launchId,
        campaignExternalId: plainLine(mapped.campaignExternalId, NAME_MAX),
        campaignName: plainLine(mapped.campaignName, NAME_MAX),
        currency: acc.currency,
        spend: new Decimal(0),
        conversations: 0,
        wonDeals: 0,
        wonAmount: new Decimal(0),
      };
      campaignBuckets.set(key, bucket);
    }
    return bucket;
  };

  const unlinkedBuckets = new Map<string, UnlinkedBucket>();
  const convsByParty = new Map<string, Array<{ referralAdId: string; openedOn: string }>>();

  for (const c of convRows) {
    const mapped = adToCampaign.get(c.referral_ad_id);
    if (mapped) {
      const bucket = ensureCampaignBucket(mapped);
      if (bucket) bucket.conversations += 1;
    } else if (!input.adAccountId) {
      let unlinked = unlinkedBuckets.get(c.referral_ad_id);
      if (!unlinked) {
        unlinked = { referralAdId: c.referral_ad_id, conversations: 0, wonDeals: 0, wonAmount: new Decimal(0) };
        unlinkedBuckets.set(c.referral_ad_id, unlinked);
      }
      unlinked.conversations += 1;
    }

    if (c.party_id !== null) {
      // Only track conversations eligible under the active filter for deal attribution.
      if (mapped || !input.adAccountId) {
        const list = convsByParty.get(c.party_id) ?? [];
        list.push({ referralAdId: c.referral_ad_id, openedOn: c.opened_on });
        convsByParty.set(c.party_id, list);
      }
    }
  }

  // Attribute won deals via CRM signal query (last-touch attributed conversation on or before wonOn, at most one ad per deal).
  // Format wonAmount using the org's base_currency (matching crm.signals.won_deals) instead of hardcoding VND.
  const tenantRow = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select('base_currency')
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  const normalizedBaseCurrency = tenantRow?.base_currency?.trim().toUpperCase() ?? '';
  const baseCurrency = /^[A-Z]{3}$/.test(normalizedBaseCurrency) ? normalizedBaseCurrency : 'VND';
  const { crmAvailable, deals } = await readWonDeals(ctx, attributionTimeZone);
  for (const deal of deals) {
    if (deal.wonOn < from || deal.wonOn > to) continue;
    const partyConvs = convsByParty.get(deal.partyId);
    if (!partyConvs) continue;
    // convRows is ordered by opened_at DESC, id DESC, so the first entry with openedOn <= deal.wonOn is last-touch.
    const match = partyConvs.find((c) => c.openedOn <= deal.wonOn);
    if (!match) continue;
    const mapped = adToCampaign.get(match.referralAdId);
    if (mapped) {
      const bucket = ensureCampaignBucket(mapped);
      if (bucket) {
        bucket.wonDeals += 1;
        bucket.wonAmount = bucket.wonAmount.plus(deal.amount);
      }
    } else if (!input.adAccountId) {
      const unlinked = unlinkedBuckets.get(match.referralAdId);
      if (unlinked) {
        unlinked.wonDeals += 1;
        unlinked.wonAmount = unlinked.wonAmount.plus(deal.amount);
      }
    }
  }

  const allCampaigns = [...campaignBuckets.values()]
    .sort(
      (a, b) =>
        b.wonDeals - a.wonDeals ||
        b.conversations - a.conversations ||
        b.spend.comparedTo(a.spend) ||
        a.campaignExternalId.localeCompare(b.campaignExternalId),
    )
    .map(
      (b): AdsAttributionCampaign => ({
        adAccountId: b.adAccountId,
        adAccountName: b.adAccountName,
        launchId: b.launchId,
        campaignExternalId: b.campaignExternalId,
        campaignName: b.campaignName,
        currency: b.currency,
        spend: spendText(b.spend, b.currency),
        conversations: b.conversations,
        wonDeals: b.wonDeals,
        wonAmount: spendText(b.wonAmount, baseCurrency),
        costPerConversation: costPerResult(b.spend, b.conversations > 0 ? b.conversations : null, b.currency),
        costPerWonDeal: costPerResult(b.spend, b.wonDeals > 0 ? b.wonDeals : null, b.currency),
      }),
    );

  const allUnlinked = [...unlinkedBuckets.values()]
    .sort((a, b) => b.wonDeals - a.wonDeals || b.conversations - a.conversations || a.referralAdId.localeCompare(b.referralAdId))
    .map(
      (u): AdsAttributionUnlinkedAd => ({
        referralAdId: u.referralAdId,
        conversations: u.conversations,
        wonDeals: u.wonDeals,
        wonAmount: spendText(u.wonAmount, baseCurrency),
      }),
    );

  const limit = input.limit;
  return {
    from,
    to,
    crmAvailable,
    wonAmountCurrency: baseCurrency,
    campaigns: allCampaigns.slice(0, limit),
    truncated: allCampaigns.length > limit,
    unlinkedAds: allUnlinked.slice(0, ADS_ATTRIBUTION_UNLINKED_ADS_MAX),
    unlinkedAdsTruncated: allUnlinked.length > ADS_ATTRIBUTION_UNLINKED_ADS_MAX,
    tainted: true,
  };
}

// Human-readable Meta ad attribution report (works with AI off, for owners and admins).
export const adsAttributionReport = defineQuery({
  name: 'ads.attribution.report',
  input: zAdsAttributionInput,
  access: ADMINS,
  handler: async (ctx, input): Promise<AdsAttributionReport> => loadMetaAttribution(ctx, input),
});

export interface AdsAttributionSpendResult {
  hasConnectedAds: boolean;
  accountSpend: Array<{ provider: string; currency: string; spend: string }>;
  campaignSpend: Array<{
    provider: string;
    externalObjectId: string;
    objectName: string;
    currency: string;
    spend: string;
  }>;
  adToCampaign: Array<{ provider: string; externalAdId: string; campaignExternalId: string; campaignName: string }>;
}

// Read-only cross-module spend aggregate for CRM cross-channel attribution & ROAS (#12390, Wave F4):
// bounded to <= 366 inclusive days, zero PII, respects org_app_on('ads') and RLS via ctx.query().
const zAdsAttributionSpendInput = z.strictObject({
  fromDay: z.iso.date(),
  toDay: z.iso.date(),
});

export const adsAttributionSpend = defineQuery({
  name: 'ads.attribution.spend',
  input: zAdsAttributionSpendInput,
  access: ['owner', 'admin', 'member', 'viewer'],
  handler: async (ctx, input): Promise<AdsAttributionSpendResult> => {
    if (input.fromDay > input.toDay || (Date.parse(`${input.toDay}T00:00:00Z`) - Date.parse(`${input.fromDay}T00:00:00Z`)) / 86_400_000 >= 366) {
      throw new DomainError('ADS_RANGE_INVALID', 422, 'Khoảng ngày chi phí quảng cáo không hợp lệ');
    }
    const { rows: acctCount } = await sql<{ n: number }>`
      SELECT pg_catalog.count(*)::int AS n
      FROM ludy_ads.ad_account
      WHERE org_id = ${ctx.orgId}::uuid
    `.execute(ctx.trx);
    const hasConnectedAds = (acctCount[0]?.n ?? 0) > 0;
    if (!hasConnectedAds) {
      return { hasConnectedAds: false, accountSpend: [], campaignSpend: [], adToCampaign: [] };
    }
    const [acctSpendRes, campSpendRes, objectRows] = await Promise.all([
      sql<{ provider: string; currency: string; spend: string }>`
        SELECT
          a.provider,
          d.currency,
          coalesce(pg_catalog.sum(d.spend), 0)::text AS spend
        FROM ludy_ads.ad_spend_day d
        JOIN ludy_ads.ad_account a
          ON a.org_id = d.org_id
         AND a.id = d.ad_account_id
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND d.level = 'account'
          AND d.day >= ${input.fromDay}::date
          AND d.day <= ${input.toDay}::date
        GROUP BY a.provider, d.currency
      `.execute(ctx.trx),
      sql<{ provider: string; external_object_id: string; object_name: string; currency: string; spend: string }>`
        SELECT
          a.provider,
          d.external_object_id,
          (pg_catalog.array_agg(d.object_name ORDER BY d.day DESC))[1] AS object_name,
          d.currency,
          coalesce(pg_catalog.sum(d.spend), 0)::text AS spend
        FROM ludy_ads.ad_spend_day d
        JOIN ludy_ads.ad_account a
          ON a.org_id = d.org_id
         AND a.id = d.ad_account_id
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND d.level = 'campaign'
          AND d.day >= ${input.fromDay}::date
          AND d.day <= ${input.toDay}::date
        GROUP BY a.provider, d.external_object_id, d.currency
      `.execute(ctx.trx),
      ctx.trx
        .selectFrom('ludy_ads.ad_object as o')
        .innerJoin('ludy_ads.ad_account as a', (j) =>
          j.onRef('a.org_id', '=', 'o.org_id').onRef('a.id', '=', 'o.ad_account_id'),
        )
        .select(['a.provider', 'o.launch_id', 'o.level', 'o.external_id', 'o.name'])
        .where('o.org_id', '=', ctx.orgId)
        .where('o.level', 'in', ['campaign', 'ad'])
        .execute(),
    ]);
    const campByLaunch = new Map<string, { provider: string; externalId: string; name: string }>();
    for (const row of objectRows) {
      if (row.level === 'campaign') {
        campByLaunch.set(row.launch_id, { provider: row.provider, externalId: row.external_id, name: row.name });
      }
    }
    const adToCampaign: Array<{ provider: string; externalAdId: string; campaignExternalId: string; campaignName: string }> = [];
    for (const row of objectRows) {
      if (row.level !== 'ad') continue;
      const camp = campByLaunch.get(row.launch_id);
      if (!camp) continue;
      adToCampaign.push({
        provider: camp.provider,
        externalAdId: row.external_id,
        campaignExternalId: camp.externalId,
        campaignName: camp.name,
      });
    }
    return {
      hasConnectedAds: true,
      accountSpend: acctSpendRes.rows.map((r) => ({ provider: r.provider, currency: r.currency, spend: r.spend })),
      campaignSpend: campSpendRes.rows.map((r) => ({
        provider: r.provider,
        externalObjectId: r.external_object_id,
        objectName: r.object_name,
        currency: r.currency,
        spend: r.spend,
      })),
      adToCampaign,
    };
  },
});

export interface AdsCampaignWorkspaceDraftItem {
  id: string;
  name: string;
  status: string;
  provider: string;
  currency: string;
  startOn: string | null;
  endOn: string | null;
  dailyBudget: string | null;
  maxSpend: string | null;
  linkUrl: string | null;
  launchState: string | null;
}

export interface AdsCampaignWorkspaceSummaryResult {
  hasConnectedAds: boolean;
  drafts: AdsCampaignWorkspaceDraftItem[];
  pickerDrafts: AdsCampaignWorkspaceDraftItem[];
  spendByCurrency: Array<{ currency: string; amount: string; count: number }>;
}

const zAdsCampaignWorkspaceSummaryInput = z.strictObject({
  ids: z.array(z.uuid()).max(100).default([]),
  utmCampaign: z.string().trim().max(80).optional(),
  fromDay: z.iso.date(),
  toDay: z.iso.date(),
  includePicker: z.boolean().optional(),
});

export const adsCampaignWorkspaceSummary = defineQuery({
  name: 'ads.campaign.workspace_summary',
  input: zAdsCampaignWorkspaceSummaryInput,
  access: ['owner', 'admin', 'member', 'viewer'],
  handler: async (ctx, input): Promise<AdsCampaignWorkspaceSummaryResult> => {
    if (
      input.fromDay > input.toDay ||
      (Date.parse(`${input.toDay}T00:00:00Z`) - Date.parse(`${input.fromDay}T00:00:00Z`)) / 86_400_000 >= 366
    ) {
      throw new DomainError('ADS_RANGE_INVALID', 422, 'Khoảng ngày chi phí quảng cáo không hợp lệ');
    }

    const uniqueIds = [...new Set(input.ids)];
    const utm = input.utmCampaign ? input.utmCampaign.trim().toLowerCase() : null;

    const { rows: acctCount } = await sql<{ n: number }>`
      SELECT pg_catalog.count(*)::int AS n
      FROM ludy_ads.ad_account
      WHERE org_id = ${ctx.orgId}::uuid
    `.execute(ctx.trx);
    const hasConnectedAds = (acctCount[0]?.n ?? 0) > 0;

    const loadDrafts = async (ids?: readonly string[]) => {
      let q = ctx.trx
        .selectFrom('ludy_ads.ad_campaign_draft as d')
        .innerJoin('ludy_ads.ad_account as a', (j) =>
          j.onRef('a.org_id', '=', 'd.org_id').onRef('a.id', '=', 'd.ad_account_id'),
        )
        .select([
          'd.id',
          'd.name',
          'd.status',
          'a.provider',
          'a.currency',
          sql<string | null>`d.start_on::text`.as('start_on'),
          sql<string | null>`d.end_on::text`.as('end_on'),
          sql<string | null>`d.daily_budget::text`.as('daily_budget'),
          sql<string | null>`d.max_spend::text`.as('max_spend'),
          'd.link_url',
        ])
        .where('d.org_id', '=', ctx.orgId);

      if (ids) {
        if (ids.length === 0) return [];
        q = q.where('d.id', 'in', [...ids]);
      } else {
        q = q.where('d.status', '<>', 'discarded').orderBy('d.updated_at', 'desc').limit(100);
      }

      const draftRows = await q.execute();
      if (draftRows.length === 0) return [];

      const draftIds = draftRows.map((r) => r.id);
      const launchRows = await ctx.trx
        .selectFrom('ludy_ads.ad_launch')
        .select(['draft_id', 'state', 'created_at'])
        .where('org_id', '=', ctx.orgId)
        .where('draft_id', 'in', draftIds)
        .orderBy('created_at', 'desc')
        .execute();
      const latestLaunchByDraft = new Map<string, string>();
      for (const l of launchRows) {
        if (!latestLaunchByDraft.has(l.draft_id)) {
          latestLaunchByDraft.set(l.draft_id, l.state);
        }
      }

      return draftRows.map(
        (r): AdsCampaignWorkspaceDraftItem => ({
          id: r.id,
          name: plainLine(r.name, NAME_MAX),
          status: r.status,
          provider: r.provider,
          currency: r.currency ?? 'VND',
          startOn: r.start_on,
          endOn: r.end_on,
          dailyBudget: r.daily_budget,
          maxSpend: r.max_spend,
          linkUrl: r.link_url,
          launchState: latestLaunchByDraft.get(r.id) ?? null,
        }),
      );
    };

    const isViewer = ctx.actor.type === 'user' && ctx.role === 'viewer';
    const [drafts, pickerDrafts] = isViewer
      ? [[], []]
      : await Promise.all([
          loadDrafts(uniqueIds),
          input.includePicker ? loadDrafts() : Promise.resolve([]),
        ]);

    const spendByCurrencyMap = new Map<string, { spend: Decimal; campaigns: Set<string> }>();
    if (hasConnectedAds && (uniqueIds.length > 0 || utm)) {
      // Find launched campaign external_ids belonging to linked drafts.
      const linkedExternalKeys = new Set<string>();
      if (uniqueIds.length > 0) {
        const { rows: objRows } = await sql<{ ad_account_id: string; external_id: string }>`
          SELECT DISTINCT o.ad_account_id, o.external_id
          FROM ludy_ads.ad_launch l
          JOIN ludy_ads.ad_object o
            ON o.org_id = l.org_id
           AND o.launch_id = l.id
          WHERE l.org_id = ${ctx.orgId}::uuid
            AND l.draft_id = ANY(${uniqueIds}::uuid[])
            AND o.level = 'campaign'
        `.execute(ctx.trx);
        for (const r of objRows) {
          linkedExternalKeys.add(`${r.ad_account_id}:${r.external_id}`);
        }
      }

      const { rows: spendRows } = await sql<{
        ad_account_id: string;
        external_object_id: string;
        object_name: string;
        currency: string;
        spend: string;
      }>`
        SELECT
          d.ad_account_id,
          d.external_object_id,
          (pg_catalog.array_agg(d.object_name ORDER BY d.day DESC))[1] AS object_name,
          d.currency,
          coalesce(pg_catalog.sum(d.spend), 0)::text AS spend
        FROM ludy_ads.ad_spend_day d
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND d.level = 'campaign'
          AND d.day >= ${input.fromDay}::date
          AND d.day <= ${input.toDay}::date
        GROUP BY d.ad_account_id, d.external_object_id, d.currency
      `.execute(ctx.trx);

      // Match unlinked platform campaigns strictly by exact name/external ID or an explicit
      // `utm_campaign=<utm>` tag so generic UTMs (e.g. "sale") never claim unrelated campaigns.
      const escapedUtm = utm !== null && utm.length > 0 ? utm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : null;
      const explicitUtmTagRe = escapedUtm
        ? new RegExp(`(?:^|[^a-z0-9_-])utm_campaign=${escapedUtm}(?![a-z0-9_-])`)
        : null;

      for (const r of spendRows) {
        const key = `${r.ad_account_id}:${r.external_object_id}`;
        const nameLower = r.object_name.trim().toLowerCase();
        const extLower = r.external_object_id.trim().toLowerCase();
        const matched =
          linkedExternalKeys.has(key) ||
          (utm !== null &&
            utm.length > 0 &&
            (extLower === utm ||
              nameLower === utm ||
              (explicitUtmTagRe !== null && explicitUtmTagRe.test(nameLower))));
        if (!matched) continue;
        const curr = r.currency || 'VND';
        let entry = spendByCurrencyMap.get(curr);
        if (!entry) {
          entry = { spend: new Decimal(0), campaigns: new Set() };
          spendByCurrencyMap.set(curr, entry);
        }
        entry.spend = entry.spend.plus(new Decimal(r.spend));
        entry.campaigns.add(key);
      }
    }

    const spendByCurrency = [...spendByCurrencyMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([currency, data]) => ({
        currency,
        amount: spendText(data.spend, currency),
        count: data.campaigns.size,
      }));

    return {
      hasConnectedAds,
      drafts,
      pickerDrafts,
      spendByCurrency,
    };
  },
});

export const attributionQueries = [adsAttributionReport, adsAttributionSpend, adsCampaignWorkspaceSummary];
