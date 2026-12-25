// SPDX-License-Identifier: AGPL-3.0-only
// Unified Multi-Channel Campaign Workspace and Combined ROI Board (#12848, Wave I4):
// - Commands (EDITORS, Runtime.execute): social.campaign.create, social.campaign.update,
//   social.campaign.archive, social.campaign.link_item, social.campaign.unlink_item
// - Queries: social.campaign.list, social.campaign.get, social.campaign.asset_options,
//   social.campaign.ai_status, social.campaign.roi_brief_source, social.mcp.campaigns
// Cross-module reads go strictly through ctx.installed() + ctx.query() (ADR-0031, zero cross-schema SQL).
// All money and ROAS calculations use SQL NUMERIC + decimal.js strictly grouped by currency.
import { sql } from 'kysely';
import { z } from 'zod';
import type {
  MemberRole,
  SocialMarketingCampaignAssetKind,
  SocialMarketingCampaignPreset,
  SocialMarketingCampaignStatus,
} from '@ludy/db';
import {
  MARKETING_CAMPAIGN_MAX_ACTIVE,
  MARKETING_CAMPAIGN_MAX_ITEMS,
  buildDeterministicCampaignRoiBrief,
  normalizeMarketingCampaignUtm,
  plainLine,
  resolveEmailUtmParams,
  vietnamDayOf,
  vietnamToday,
  zId,
  zMarketingCampaignArchiveInput,
  zMarketingCampaignCreateInput,
  zMarketingCampaignLinkItemInput,
  zMarketingCampaignListInput,
  zMarketingCampaignRoiBriefInput,
  zMarketingCampaignUnlinkItemInput,
  zMarketingCampaignUpdateInput,
  type MarketingCampaignAssetOption,
  type MarketingCampaignAssetOptionsOutput,
  type MarketingCampaignChecklistItem,
  type MarketingCampaignCurrencyAmount,
  type MarketingCampaignCurrencyRoas,
  type MarketingCampaignDetail,
  type MarketingCampaignLinkedItem,
  type MarketingCampaignListOutput,
  type MarketingCampaignRoi,
  type MarketingCampaignSummary,
} from '@ludy/kernel-contract';
import { Decimal, money, type DecimalValue } from '@ludy/l10n-vn';
import {
  DomainError,
  defineCommand,
  defineQuery,
  requireMcpGrant,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import { channelScope, connectionInScope, postInScope, refusePostOutside } from './channel-access.ts';
import { PROVIDERS } from './domain/channels.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];
const MAX_ROI_WINDOW_DAYS = 365;
const ACTIVE_UTM_UNIQUE_INDEX = 'marketing_campaign_org_utm_active_uq';
export const MCP_CAMPAIGNS_DEFAULT = 25;
export const MCP_CAMPAIGNS_MAX = 50;

interface RawCampaignRow {
  id: string;
  name: string;
  status: SocialMarketingCampaignStatus;
  occasion_preset: SocialMarketingCampaignPreset | null;
  utm_campaign: string;
  goal_summary: string | null;
  starts_at: Date | null;
  ends_at: Date | null;
  budget_amount: string | null;
  currency: string;
  archived_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface RawCampaignItemRow {
  id: string;
  campaign_id: string;
  asset_kind: SocialMarketingCampaignAssetKind;
  asset_id: string;
  asset_label: string | null;
  created_at: Date;
}

interface EmailWorkspaceItem {
  id: string;
  name: string;
  status: string;
  scheduledAt: string | null;
  sentAt: string | null;
  utmEnabled: boolean;
  utmCampaign: string | null;
  totalRecipients: number;
  queuedCount: number;
  openCount: number;
}

interface EmailWorkspaceSummary {
  campaigns: EmailWorkspaceItem[];
  pickerCampaigns: EmailWorkspaceItem[];
  topics: Array<{ id: string; name: string }>;
  audiences: Array<{ id: string; name: string }>;
  totals: {
    recipients: number;
    opens: number;
  };
}

interface AdsWorkspaceDraftItem {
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

interface AdsWorkspaceSummary {
  hasConnectedAds: boolean;
  drafts: AdsWorkspaceDraftItem[];
  pickerDrafts: AdsWorkspaceDraftItem[];
  spendByCurrency: MarketingCampaignCurrencyAmount[];
}

interface CrmWorkspacePromoItem {
  id: string;
  code: string;
  name: string;
  status: string;
  discountKind: string;
  discountValue: string;
  currency: string | null;
  startsAt: string | null;
  expiresAt: string | null;
  redemptionCount: number;
  maxTotalUses: number | null;
}

interface CrmWorkspaceRoi {
  leads: number;
  bookings: number;
  deals: number;
  wonDeals: number;
  confirmedOrders: number;
  promoRedemptions: number;
  revenueByCurrency: MarketingCampaignCurrencyAmount[];
  promoCodes: CrmWorkspacePromoItem[];
  pickerPromoCodes: CrmWorkspacePromoItem[];
}

export interface CampaignRoiBriefSourceOutput {
  campaignId: string;
  campaignName: string;
  utmCampaign: string;
  occasionPreset: SocialMarketingCampaignPreset | null;
  status: SocialMarketingCampaignStatus;
  language: 'vi' | 'en';
  aiStopped: boolean;
  aiAutoDraftOff: boolean;
  aiBudgetSpent: boolean;
  warningCount: number;
  unapprovedCount: number;
  roi: MarketingCampaignRoi;
  allowedFigures: string[];
  deterministicSummary: string;
  deterministicTakeaways: string[];
}

export interface McpMarketingCampaignItem {
  id: string;
  name: string;
  status: SocialMarketingCampaignStatus;
  occasionPreset: SocialMarketingCampaignPreset | null;
  utmCampaign: string;
  goalSummary: string | null;
  startsAt: string | null;
  endsAt: string | null;
  budgetAmount: string | null;
  currency: string;
  assetCounts: MarketingCampaignSummary['assetCounts'];
  createdAt: string;
  updatedAt: string;
}

export interface McpMarketingCampaignsOutput {
  campaigns: McpMarketingCampaignItem[];
  truncated: boolean;
  tainted: true;
}

const CAMPAIGN_COLS = [
  'id',
  'name',
  'status',
  'occasion_preset',
  'utm_campaign',
  'goal_summary',
  'starts_at',
  'ends_at',
  'budget_amount',
  'currency',
  'archived_at',
  'created_at',
  'updated_at',
] as const;

function userOf(actor: { type: string; userId?: string }): string {
  if (actor.type !== 'user' || !actor.userId) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng trong tổ chức mới thực hiện được thao tác này');
  }
  return actor.userId;
}

function emptyAssetCounts(): MarketingCampaignSummary['assetCounts'] {
  return {
    socialPost: 0,
    emailCampaign: 0,
    adsCampaign: 0,
    landingPage: 0,
    campaignQr: 0,
    promoCode: 0,
    total: 0,
  };
}

function shiftIsoDay(day: string, deltaDays: number): string {
  const ms = Date.parse(`${day}T00:00:00Z`) + deltaDays * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

function formatDecimalFixed(value: DecimalValue): string {
  const fixed = value.toFixed();
  if (!fixed.includes('.')) return fixed;
  return fixed.replace(/\.?0+$/, '') || '0';
}

function safeRoas(revenue: DecimalValue, spend: DecimalValue): string | null {
  if (!spend.isFinite() || spend.lte(0) || !revenue.isFinite()) return null;
  const ratio = revenue.div(spend).toDecimalPlaces(2);
  if (!ratio.isFinite()) return null;
  return ratio.toFixed(2);
}

function canonicalFigure(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  try {
    const raw = typeof value === 'number' ? (Number.isFinite(value) ? String(value) : '') : value.trim();
    if (raw === '' || !/^-?\d+(\.\d+)?$/.test(raw)) return null;
    const d = new Decimal(raw);
    if (!d.isFinite()) return null;
    return d.isZero() ? '0' : formatDecimalFixed(d);
  } catch {
    return null;
  }
}

function extractUtmCampaignFromUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    const val = parsed.searchParams.get('utm_campaign');
    return val ? val.trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

function extractUtmCampaignFromSettings(settings: unknown): string | null {
  if (!settings || typeof settings !== 'object') return null;
  const utm = (settings as Record<string, unknown>).utm;
  if (!utm || typeof utm !== 'object') return null;
  const camp = (utm as Record<string, unknown>).campaign;
  return typeof camp === 'string' && camp.trim().length > 0 ? camp.trim().toLowerCase() : null;
}

function resolveCampaignRoiWindow(
  campaign: Pick<RawCampaignRow, 'starts_at' | 'ends_at' | 'created_at'>,
  now: Date = new Date(),
): { fromDay: string; toDay: string } {
  const today = vietnamToday(now);
  const rawEndDay = campaign.ends_at ? vietnamDayOf(campaign.ends_at) : today;
  let toDay = rawEndDay > today ? today : rawEndDay;
  let fromDay: string;
  if (campaign.starts_at) {
    fromDay = vietnamDayOf(campaign.starts_at);
    if (toDay < fromDay) {
      // Campaign has not started yet (starts_at > today): keep a 1-day window at starts_at
      // rather than letting a far-future ends_at push fromDay past today.
      toDay = fromDay;
    }
  } else {
    const createdDay = vietnamDayOf(campaign.created_at);
    fromDay = createdDay && createdDay <= toDay ? createdDay : shiftIsoDay(toDay, -29);
  }
  const spanDays = Math.floor((Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / 86_400_000);
  if (spanDays >= MAX_ROI_WINDOW_DAYS) {
    fromDay = shiftIsoDay(toDay, -(MAX_ROI_WINDOW_DAYS - 1));
  }
  return { fromDay, toDay };
}

function toSummary(
  row: RawCampaignRow,
  counts: MarketingCampaignSummary['assetCounts'] = emptyAssetCounts(),
): MarketingCampaignSummary {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    occasionPreset: row.occasion_preset,
    utmCampaign: row.utm_campaign,
    goalSummary: row.goal_summary,
    startsAt: row.starts_at ? row.starts_at.toISOString() : null,
    endsAt: row.ends_at ? row.ends_at.toISOString() : null,
    budgetAmount: row.budget_amount !== null ? formatDecimalFixed(money(row.budget_amount)) : null,
    currency: row.currency,
    archivedAt: row.archived_at ? row.archived_at.toISOString() : null,
    assetCounts: counts,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function isPromoMissingCampaignCoverage(
  promoStartsAt: string | null,
  promoExpiresAt: string | null,
  campaignStartsAt: Date | null,
  campaignEndsAt: Date | null,
): boolean {
  const pStart = promoStartsAt ? Date.parse(promoStartsAt) : Number.NaN;
  const pEnd = promoExpiresAt ? Date.parse(promoExpiresAt) : Number.NaN;
  const cStart = campaignStartsAt ? campaignStartsAt.getTime() : null;
  const cEnd = campaignEndsAt ? campaignEndsAt.getTime() : null;
  if (cStart !== null && !Number.isNaN(pStart) && pStart > cStart) return true;
  if (cEnd !== null && !Number.isNaN(pEnd) && pEnd < cEnd) return true;
  if (cStart !== null && !Number.isNaN(pEnd) && pEnd <= cStart) return true;
  if (cEnd !== null && !Number.isNaN(pStart) && pStart >= cEnd) return true;
  return false;
}

function isOutsideCampaignWindow(
  itemIso: string | null,
  startsAt: Date | null,
  endsAt: Date | null,
): boolean {
  if (!itemIso) return false;
  const ts = Date.parse(itemIso);
  if (!Number.isFinite(ts)) return false;
  if (startsAt && ts < startsAt.getTime()) return true;
  if (endsAt && ts > endsAt.getTime()) return true;
  return false;
}

function isDateSpanOutsideCampaignWindow(
  startOn: string | null,
  endOn: string | null,
  startsAt: Date | null,
  endsAt: Date | null,
): boolean {
  if (!startsAt && !endsAt) return false;
  const campStartDay = startsAt ? vietnamDayOf(startsAt) : null;
  const campEndDay = endsAt ? vietnamDayOf(endsAt) : null;
  if (startOn && campStartDay && startOn < campStartDay) return true;
  if (endOn && campEndDay && endOn > campEndDay) return true;
  if (startOn && campEndDay && startOn > campEndDay) return true;
  if (endOn && campStartDay && endOn < campStartDay) return true;
  return false;
}

async function isWholeOrgEntityScope(trx: QueryContext['trx']): Promise<boolean> {
  const { rows } = await sql<{ whole: boolean }>`
    SELECT coalesce('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]), false) AS whole
  `.execute(trx);
  return Boolean(rows[0]?.whole);
}

function redactedUuid(index: number, bucket: number): string {
  const seq = String(bucket * 10_000 + index + 1).padStart(12, '0');
  return `00000000-0000-4000-8000-${seq}`;
}

async function loadAssetCountsMap(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  campaignIds: readonly string[],
): Promise<Map<string, MarketingCampaignSummary['assetCounts']>> {
  const out = new Map<string, MarketingCampaignSummary['assetCounts']>();
  if (campaignIds.length === 0) return out;

  const { rows } = await sql<{ campaign_id: string; asset_kind: SocialMarketingCampaignAssetKind; cnt: number }>`
    SELECT campaign_id, asset_kind, pg_catalog.count(*)::int AS cnt
    FROM ludy_social.marketing_campaign_item
    WHERE org_id = ${ctx.orgId}::uuid
      AND campaign_id = ANY(${[...campaignIds]}::uuid[])
    GROUP BY campaign_id, asset_kind
  `.execute(ctx.trx);

  for (const r of rows) {
    let entry = out.get(r.campaign_id);
    if (!entry) {
      entry = emptyAssetCounts();
      out.set(r.campaign_id, entry);
    }
    if (r.asset_kind === 'social_post') entry.socialPost += r.cnt;
    else if (r.asset_kind === 'email_campaign') entry.emailCampaign += r.cnt;
    else if (r.asset_kind === 'ads_campaign') entry.adsCampaign += r.cnt;
    else if (r.asset_kind === 'landing_page') entry.landingPage += r.cnt;
    else if (r.asset_kind === 'campaign_qr') entry.campaignQr += r.cnt;
    else if (r.asset_kind === 'promo_code') entry.promoCode += r.cnt;
    entry.total += r.cnt;
  }
  return out;
}

async function queryEmailWorkspace(
  ctx: Pick<QueryContext, 'installed' | 'query'>,
  input: { ids: string[]; utmCampaign?: string; fromDay?: string; toDay?: string; includePicker?: boolean },
): Promise<{ available: boolean; data: EmailWorkspaceSummary }> {
  const empty: EmailWorkspaceSummary = {
    campaigns: [],
    pickerCampaigns: [],
    topics: [],
    audiences: [],
    totals: { recipients: 0, opens: 0 },
  };
  if (!ctx.installed('email')) return { available: false, data: empty };
  try {
    const res = await ctx.query<EmailWorkspaceSummary>('email.campaign.workspace_summary', input);
    return res.status === 'ok' ? { available: true, data: res.value } : { available: false, data: empty };
  } catch (error: unknown) {
    if (error instanceof DomainError && (error.code === 'MODULE_DISABLED' || error.code === 'APP_DISABLED')) {
      return { available: false, data: empty };
    }
    throw error;
  }
}

async function queryAdsWorkspace(
  ctx: Pick<QueryContext, 'installed' | 'query'>,
  input: { ids: string[]; utmCampaign?: string; fromDay: string; toDay: string; includePicker?: boolean },
): Promise<{ available: boolean; data: AdsWorkspaceSummary }> {
  const empty: AdsWorkspaceSummary = { hasConnectedAds: false, drafts: [], pickerDrafts: [], spendByCurrency: [] };
  if (!ctx.installed('ads')) return { available: false, data: empty };
  try {
    const res = await ctx.query<AdsWorkspaceSummary>('ads.campaign.workspace_summary', input);
    return res.status === 'ok' ? { available: true, data: res.value } : { available: false, data: empty };
  } catch (error: unknown) {
    if (error instanceof DomainError && (error.code === 'MODULE_DISABLED' || error.code === 'APP_DISABLED')) {
      return { available: false, data: empty };
    }
    throw error;
  }
}

async function queryCrmWorkspace(
  ctx: Pick<QueryContext, 'installed' | 'query'>,
  input: {
    utmCampaign?: string;
    landingPageIds: string[];
    promoCodeIds: string[];
    fromDay: string;
    toDay: string;
    includePicker?: boolean;
  },
): Promise<{ available: boolean; data: CrmWorkspaceRoi }> {
  const empty: CrmWorkspaceRoi = {
    leads: 0,
    bookings: 0,
    deals: 0,
    wonDeals: 0,
    confirmedOrders: 0,
    promoRedemptions: 0,
    revenueByCurrency: [],
    promoCodes: [],
    pickerPromoCodes: [],
  };
  if (!ctx.installed('crm')) return { available: false, data: empty };
  try {
    const res = await ctx.query<CrmWorkspaceRoi>('crm.campaign.workspace_roi', input);
    return res.status === 'ok' ? { available: true, data: res.value } : { available: false, data: empty };
  } catch (error: unknown) {
    if (error instanceof DomainError && (error.code === 'MODULE_DISABLED' || error.code === 'APP_DISABLED')) {
      return { available: false, data: empty };
    }
    throw error;
  }
}

function buildRoasByCurrency(
  revenueByCurrency: readonly MarketingCampaignCurrencyAmount[],
  adSpendByCurrency: readonly MarketingCampaignCurrencyAmount[],
): MarketingCampaignCurrencyRoas[] {
  const currencies = new Set<string>();
  const revMap = new Map<string, DecimalValue>();
  const spendMap = new Map<string, DecimalValue>();
  for (const r of revenueByCurrency) {
    currencies.add(r.currency);
    revMap.set(r.currency, money(r.amount));
  }
  for (const s of adSpendByCurrency) {
    currencies.add(s.currency);
    spendMap.set(s.currency, money(s.amount));
  }
  return [...currencies]
    .sort((a, b) => a.localeCompare(b))
    .map((currency) => {
      const spend = spendMap.get(currency) ?? money('0');
      const revenue = revMap.get(currency) ?? money('0');
      return {
        currency,
        spend: formatDecimalFixed(spend),
        revenue: formatDecimalFixed(revenue),
        roas: safeRoas(revenue, spend),
      };
    });
}

function collectCampaignRoiFigures(roi: MarketingCampaignRoi, warningCount: number): string[] {
  const out = new Set<string>();
  const add = (val: string | number | null | undefined) => {
    const c = canonicalFigure(val);
    if (c !== null) out.add(c);
  };
  add(roi.qrScans);
  add(roi.leads);
  add(roi.bookings);
  add(roi.deals);
  add(roi.wonDeals);
  add(roi.confirmedOrders);
  add(roi.promoRedemptions);
  add(roi.emailRecipients);
  add(roi.emailOpens);
  add(warningCount);
  for (const rev of roi.revenueByCurrency) {
    add(rev.amount);
    add(rev.count);
  }
  for (const sp of roi.adSpendByCurrency) {
    add(sp.amount);
    add(sp.count);
  }
  for (const roas of roi.roasByCurrency) {
    add(roas.spend);
    add(roas.revenue);
    add(roas.roas);
  }
  return [...out].sort();
}

async function loadCampaignDetail(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'installed' | 'query' | 'actor' | 'role'>,
  campaignId: string,
  now: Date = new Date(),
): Promise<MarketingCampaignDetail> {
  const campaign = await ctx.trx
    .selectFrom('ludy_social.marketing_campaign')
    .select([...CAMPAIGN_COLS])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', campaignId)
    .executeTakeFirst();

  if (!campaign) {
    throw new DomainError('CAMPAIGN_NOT_FOUND', 404, 'Không tìm thấy chiến dịch này');
  }

  const rawItems = await ctx.trx
    .selectFrom('ludy_social.marketing_campaign_item')
    .select(['id', 'campaign_id', 'asset_kind', 'asset_id', 'asset_label', 'created_at'])
    .where('org_id', '=', ctx.orgId)
    .where('campaign_id', '=', campaign.id)
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();

  const socialPostIds: string[] = [];
  const emailCampaignIds: string[] = [];
  const adsCampaignIds: string[] = [];
  const landingPageIds: string[] = [];
  const campaignQrIds: string[] = [];
  const promoCodeIds: string[] = [];
  const counts = emptyAssetCounts();

  for (const item of rawItems) {
    counts.total += 1;
    switch (item.asset_kind) {
      case 'social_post':
        socialPostIds.push(item.asset_id);
        counts.socialPost += 1;
        break;
      case 'email_campaign':
        emailCampaignIds.push(item.asset_id);
        counts.emailCampaign += 1;
        break;
      case 'ads_campaign':
        adsCampaignIds.push(item.asset_id);
        counts.adsCampaign += 1;
        break;
      case 'landing_page':
        landingPageIds.push(item.asset_id);
        counts.landingPage += 1;
        break;
      case 'campaign_qr':
        campaignQrIds.push(item.asset_id);
        counts.campaignQr += 1;
        break;
      case 'promo_code':
        promoCodeIds.push(item.asset_id);
        counts.promoCode += 1;
        break;
    }
  }

  const { fromDay, toDay } = resolveCampaignRoiWindow(campaign, now);
  const canonicalUtm = campaign.utm_campaign.trim().toLowerCase();

  const isViewer = ctx.actor.type === 'user' && ctx.role === 'viewer';
  const [scope, wholeOrgEntities] = await Promise.all([
    channelScope(ctx),
    isWholeOrgEntityScope(ctx.trx),
  ]);

  const [
    postRows,
    variantRows,
    landingPageRows,
    qrRows,
    qrScansRes,
    emailRes,
    adsRes,
    crmRes,
  ] = await Promise.all([
    socialPostIds.length === 0
      ? Promise.resolve([])
      : ctx.trx
          .selectFrom('ludy_social.post as p')
          .select(['p.id', 'p.title', 'p.body', 'p.link_url', 'p.status', 'p.scheduled_at', 'p.archived_at'])
          .where('p.org_id', '=', ctx.orgId)
          .where('p.id', 'in', socialPostIds)
          .where(() => postInScope(scope))
          .execute(),
    socialPostIds.length === 0
      ? Promise.resolve([])
      : ctx.trx
          .selectFrom('ludy_social.post_variant')
          .select(['post_id', 'status', 'scheduled_at', 'queue_slot_at', 'link_url', 'settings'])
          .where('org_id', '=', ctx.orgId)
          .where('post_id', 'in', socialPostIds)
          .where(() => connectionInScope(scope, 'channel_connection_id'))
          .execute(),
    landingPageIds.length === 0
      ? Promise.resolve([])
      : ctx.trx
          .selectFrom('ludy_social.landing_page')
          .select(['id', 'slug', 'title', 'status', 'allow_promo_code'])
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', landingPageIds)
          .execute(),
    campaignQrIds.length === 0
      ? Promise.resolve([])
      : ctx.trx
          .selectFrom('ludy_social.campaign_qr')
          .select(['id', 'code', 'name', 'placement', 'status', 'utm_campaign'])
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', campaignQrIds)
          .execute(),
    sql<{ qr_id: string; scans: string }>`
      SELECT
        q.id AS qr_id,
        coalesce(pg_catalog.sum(s.scan_count), 0)::text AS scans
      FROM ludy_social.campaign_qr q
      LEFT JOIN ludy_social.campaign_qr_scan_daily s
        ON s.org_id = q.org_id
       AND s.campaign_qr_id = q.id
       AND s.scan_date >= ${fromDay}::date
       AND s.scan_date <= ${toDay}::date
      WHERE q.org_id = ${ctx.orgId}::uuid
        AND (
          pg_catalog.lower(q.utm_campaign) = ${canonicalUtm}
          OR (${campaignQrIds.length > 0} AND q.id = ANY(${campaignQrIds}::uuid[]))
        )
      GROUP BY q.id
    `.execute(ctx.trx),
    queryEmailWorkspace(ctx, { ids: emailCampaignIds, utmCampaign: canonicalUtm, fromDay, toDay }),
    queryAdsWorkspace(ctx, { ids: adsCampaignIds, utmCampaign: canonicalUtm, fromDay, toDay }),
    queryCrmWorkspace(ctx, {
      utmCampaign: canonicalUtm,
      landingPageIds,
      promoCodeIds,
      fromDay,
      toDay,
    }),
  ]);

  const postById = new Map(postRows.map((p) => [p.id, p]));
  const variantsByPost = new Map<string, typeof variantRows>();
  for (const v of variantRows) {
    const list = variantsByPost.get(v.post_id) ?? [];
    list.push(v);
    variantsByPost.set(v.post_id, list);
  }
  const lpById = new Map(landingPageRows.map((lp) => [lp.id, lp]));
  const qrById = new Map(qrRows.map((qr) => [qr.id, qr]));
  const scansByQrId = new Map<string, number>();
  let totalQrScans = 0;
  for (const row of qrScansRes.rows) {
    const n = Number.parseInt(row.scans, 10) || 0;
    scansByQrId.set(row.qr_id, n);
    totalQrScans += n;
  }
  const emailById = new Map(emailRes.data.campaigns.map((e) => [e.id, e]));
  const adsById = new Map(adsRes.data.drafts.map((a) => [a.id, a]));
  const promoById = new Map(crmRes.data.promoCodes.map((p) => [p.id, p]));

  let unapprovedSocialPosts = 0;
  let unapprovedEmailCampaigns = 0;
  let unapprovedAdsDrafts = 0;
  let unpublishedLandingPages = 0;
  let inactivePromoCodes = 0;
  let inactiveCampaignQrs = 0;
  let scheduleMismatchCount = 0;
  let utmMismatchCount = 0;

  const postVariantsNeedApproval = (
    postStatus: string,
    variants: ReadonlyArray<{ status: string }>,
  ): boolean => {
    const activeVariants = variants.filter((v) => v.status !== 'cancelled');
    if (activeVariants.length === 0) return postStatus === 'draft';
    return activeVariants.some(
      (v) =>
        v.status === 'draft' ||
        v.status === 'in_review' ||
        v.status === 'changes_requested' ||
        v.status === 'rejected',
    );
  };

  const linkedItems: MarketingCampaignLinkedItem[] = rawItems.map((raw, itemIndex) => {
    if (raw.asset_kind === 'social_post') {
      const post = postById.get(raw.asset_id);
      if (!post) {
        if (scope !== null) {
          return {
            id: redactedUuid(itemIndex, 1),
            assetKind: raw.asset_kind,
            assetId: redactedUuid(itemIndex, 2),
            assetLabel: null,
            title: 'Bài đăng ngoài phạm vi kênh',
            status: 'restricted',
            scheduledAt: null,
            startsAt: null,
            endsAt: null,
            utmCampaign: null,
            utmMatches: true,
            needsApproval: false,
            scheduleMismatch: false,
            missing: false,
            slugOrCode: null,
            metricSummary: null,
            createdAt: raw.created_at.toISOString(),
          };
        }
        return {
          id: raw.id,
          assetKind: raw.asset_kind,
          assetId: raw.asset_id,
          assetLabel: raw.asset_label,
          title: raw.asset_label ?? 'Bài đăng đã xóa',
          status: 'missing',
          scheduledAt: null,
          startsAt: null,
          endsAt: null,
          utmCampaign: null,
          utmMatches: true,
          needsApproval: false,
          scheduleMismatch: false,
          missing: true,
          slugOrCode: null,
          metricSummary: null,
          createdAt: raw.created_at.toISOString(),
        };
      }
      const variants = variantsByPost.get(post.id) ?? [];
      const needsApproval = postVariantsNeedApproval(post.status, variants);
      if (needsApproval) unapprovedSocialPosts += 1;

      const variantScheduleDates = variants
        .map((v) => v.queue_slot_at ?? v.scheduled_at)
        .filter((d): d is Date => d !== null)
        .sort((a, b) => a.getTime() - b.getTime());
      const earliestVariantAt = variantScheduleDates[0];
      const effectiveAt = (earliestVariantAt ?? post.scheduled_at)?.toISOString() ?? null;
      const scheduleMismatch =
        variantScheduleDates.length > 0
          ? variantScheduleDates.some((d) => isOutsideCampaignWindow(d.toISOString(), campaign.starts_at, campaign.ends_at))
          : isOutsideCampaignWindow(effectiveAt, campaign.starts_at, campaign.ends_at);
      if (scheduleMismatch) scheduleMismatchCount += 1;

      // Match publishing.ts / domain/utm.ts tagLink(): an explicit utm_campaign already on the
      // variant's effective URL takes precedence over settings.utm.campaign.
      const utms = (
        variants.length > 0
          ? variants.map(
              (v) =>
                extractUtmCampaignFromUrl(v.link_url ?? post.link_url) ??
                extractUtmCampaignFromSettings(v.settings),
            )
          : [extractUtmCampaignFromUrl(post.link_url)]
      ).filter((u): u is string => Boolean(u));
      const mismatchedUtm = utms.find((u) => u !== canonicalUtm);
      const utmMatches = mismatchedUtm === undefined;
      const detectedUtm = mismatchedUtm ?? utms[0] ?? null;
      if (!utmMatches) utmMismatchCount += 1;

      const fallbackTitle = (post.title ?? '').trim() || plainLine(post.body, 80) || 'Bài đăng mạng xã hội';
      return {
        id: raw.id,
        assetKind: raw.asset_kind,
        assetId: raw.asset_id,
        assetLabel: raw.asset_label,
        title: raw.asset_label ?? fallbackTitle,
        status: post.archived_at ? 'archived' : post.status,
        scheduledAt: effectiveAt,
        startsAt: null,
        endsAt: null,
        utmCampaign: detectedUtm,
        utmMatches,
        needsApproval,
        scheduleMismatch,
        missing: false,
        slugOrCode: null,
        metricSummary: `${variants.length} kênh`,
        createdAt: raw.created_at.toISOString(),
      };
    }

    if (raw.asset_kind === 'email_campaign') {
      if (isViewer) {
        return {
          id: redactedUuid(itemIndex, 3),
          assetKind: raw.asset_kind,
          assetId: redactedUuid(itemIndex, 4),
          assetLabel: null,
          title: 'Chiến dịch email',
          status: 'restricted',
          scheduledAt: null,
          startsAt: null,
          endsAt: null,
          utmCampaign: null,
          utmMatches: true,
          needsApproval: false,
          scheduleMismatch: false,
          missing: false,
          slugOrCode: null,
          metricSummary: null,
          createdAt: raw.created_at.toISOString(),
        };
      }
      const email = emailById.get(raw.asset_id);
      if (!email) {
        return {
          id: raw.id,
          assetKind: raw.asset_kind,
          assetId: raw.asset_id,
          assetLabel: raw.asset_label,
          title: raw.asset_label ?? 'Chiến dịch email',
          status: emailRes.available ? 'missing' : 'module_off',
          scheduledAt: null,
          startsAt: null,
          endsAt: null,
          utmCampaign: null,
          utmMatches: true,
          needsApproval: false,
          scheduleMismatch: false,
          missing: emailRes.available,
          slugOrCode: null,
          metricSummary: null,
          createdAt: raw.created_at.toISOString(),
        };
      }
      const needsApproval = email.status === 'draft' || email.status === 'in_review';
      if (needsApproval) unapprovedEmailCampaigns += 1;

      const scheduleMismatch = isOutsideCampaignWindow(email.scheduledAt, campaign.starts_at, campaign.ends_at);
      if (scheduleMismatch) scheduleMismatchCount += 1;

      const resolvedEmailUtm = resolveEmailUtmParams(
        { utmEnabled: email.utmEnabled, utmCampaign: email.utmCampaign },
        { name: email.name },
      );
      const detectedUtm = resolvedEmailUtm ? resolvedEmailUtm.utm_campaign.trim().toLowerCase() : null;
      const utmMatches = resolvedEmailUtm !== null && detectedUtm === canonicalUtm;
      if (!utmMatches) utmMismatchCount += 1;

      return {
        id: raw.id,
        assetKind: raw.asset_kind,
        assetId: raw.asset_id,
        assetLabel: raw.asset_label,
        title: raw.asset_label ?? email.name,
        status: email.status,
        scheduledAt: email.scheduledAt ?? email.sentAt,
        startsAt: null,
        endsAt: null,
        utmCampaign: detectedUtm,
        utmMatches,
        needsApproval,
        scheduleMismatch,
        missing: false,
        slugOrCode: null,
        metricSummary: email.totalRecipients > 0 ? `${email.totalRecipients} người nhận · ${email.openCount} mở` : null,
        createdAt: raw.created_at.toISOString(),
      };
    }

    if (raw.asset_kind === 'ads_campaign') {
      if (isViewer) {
        return {
          id: redactedUuid(itemIndex, 5),
          assetKind: raw.asset_kind,
          assetId: redactedUuid(itemIndex, 6),
          assetLabel: null,
          title: 'Chiến dịch quảng cáo',
          status: 'restricted',
          scheduledAt: null,
          startsAt: null,
          endsAt: null,
          utmCampaign: null,
          utmMatches: true,
          needsApproval: false,
          scheduleMismatch: false,
          missing: false,
          slugOrCode: null,
          metricSummary: null,
          createdAt: raw.created_at.toISOString(),
        };
      }
      const draft = adsById.get(raw.asset_id);
      if (!draft) {
        // When Ads is enabled and the caller is restricted to specific legal entities, Ads RLS
        // hides drafts belonging to other entities. Redact link IDs and labels instead of leaking them.
        if (adsRes.available && !wholeOrgEntities) {
          return {
            id: redactedUuid(itemIndex, 5),
            assetKind: raw.asset_kind,
            assetId: redactedUuid(itemIndex, 6),
            assetLabel: null,
            title: 'Chiến dịch quảng cáo ngoài phạm vi đơn vị',
            status: 'restricted',
            scheduledAt: null,
            startsAt: null,
            endsAt: null,
            utmCampaign: null,
            utmMatches: true,
            needsApproval: false,
            scheduleMismatch: false,
            missing: false,
            slugOrCode: null,
            metricSummary: null,
            createdAt: raw.created_at.toISOString(),
          };
        }
        return {
          id: raw.id,
          assetKind: raw.asset_kind,
          assetId: raw.asset_id,
          assetLabel: raw.asset_label,
          title: raw.asset_label ?? 'Chiến dịch quảng cáo',
          status: adsRes.available ? 'missing' : 'module_off',
          scheduledAt: null,
          startsAt: null,
          endsAt: null,
          utmCampaign: null,
          utmMatches: true,
          needsApproval: false,
          scheduleMismatch: false,
          missing: adsRes.available,
          slugOrCode: null,
          metricSummary: null,
          createdAt: raw.created_at.toISOString(),
        };
      }
      const needsApproval = draft.status === 'draft' || draft.status === 'submitted';
      if (needsApproval) unapprovedAdsDrafts += 1;

      const scheduleMismatch = isDateSpanOutsideCampaignWindow(
        draft.startOn,
        draft.endOn,
        campaign.starts_at,
        campaign.ends_at,
      );
      if (scheduleMismatch) scheduleMismatchCount += 1;

      const detectedUtm = extractUtmCampaignFromUrl(draft.linkUrl);
      const utmMatches = detectedUtm === null || detectedUtm === canonicalUtm;
      if (!utmMatches) utmMismatchCount += 1;

      return {
        id: raw.id,
        assetKind: raw.asset_kind,
        assetId: raw.asset_id,
        assetLabel: raw.asset_label,
        title: raw.asset_label ?? draft.name,
        status: draft.launchState ? `${draft.status} (${draft.launchState})` : draft.status,
        scheduledAt: null,
        startsAt: draft.startOn,
        endsAt: draft.endOn,
        utmCampaign: detectedUtm,
        utmMatches,
        needsApproval,
        scheduleMismatch,
        missing: false,
        slugOrCode: draft.provider,
        metricSummary: draft.maxSpend ? `Tối đa ${draft.maxSpend} ${draft.currency}` : null,
        createdAt: raw.created_at.toISOString(),
      };
    }

    if (raw.asset_kind === 'landing_page') {
      const lp = lpById.get(raw.asset_id);
      if (!lp) {
        return {
          id: raw.id,
          assetKind: raw.asset_kind,
          assetId: raw.asset_id,
          assetLabel: raw.asset_label,
          title: raw.asset_label ?? 'Trang đích đã xóa',
          status: 'missing',
          scheduledAt: null,
          startsAt: null,
          endsAt: null,
          utmCampaign: null,
          utmMatches: true,
          needsApproval: false,
          scheduleMismatch: false,
          missing: true,
          slugOrCode: null,
          metricSummary: null,
          createdAt: raw.created_at.toISOString(),
        };
      }
      const needsApproval = lp.status !== 'published';
      if (needsApproval) unpublishedLandingPages += 1;
      return {
        id: raw.id,
        assetKind: raw.asset_kind,
        assetId: raw.asset_id,
        assetLabel: raw.asset_label,
        title: raw.asset_label ?? lp.title,
        status: lp.status,
        scheduledAt: null,
        startsAt: null,
        endsAt: null,
        utmCampaign: canonicalUtm,
        utmMatches: true,
        needsApproval,
        scheduleMismatch: false,
        missing: false,
        slugOrCode: `/p/${lp.slug}`,
        metricSummary: lp.allow_promo_code ? 'Hỗ trợ mã giảm giá' : null,
        createdAt: raw.created_at.toISOString(),
      };
    }

    if (raw.asset_kind === 'campaign_qr') {
      const qr = qrById.get(raw.asset_id);
      if (!qr) {
        return {
          id: raw.id,
          assetKind: raw.asset_kind,
          assetId: raw.asset_id,
          assetLabel: raw.asset_label,
          title: raw.asset_label ?? 'Mã QR đã xóa',
          status: 'missing',
          scheduledAt: null,
          startsAt: null,
          endsAt: null,
          utmCampaign: null,
          utmMatches: true,
          needsApproval: false,
          scheduleMismatch: false,
          missing: true,
          slugOrCode: null,
          metricSummary: null,
          createdAt: raw.created_at.toISOString(),
        };
      }
      const detectedUtm = qr.utm_campaign.trim().toLowerCase();
      const utmMatches = detectedUtm === canonicalUtm;
      if (!utmMatches) utmMismatchCount += 1;
      const qrNeedsAttention = qr.status !== 'active';
      if (qrNeedsAttention) inactiveCampaignQrs += 1;
      const scans = scansByQrId.get(qr.id) ?? 0;
      return {
        id: raw.id,
        assetKind: raw.asset_kind,
        assetId: raw.asset_id,
        assetLabel: raw.asset_label,
        title: raw.asset_label ?? qr.name,
        status: qr.status,
        scheduledAt: null,
        startsAt: null,
        endsAt: null,
        utmCampaign: detectedUtm,
        utmMatches,
        needsApproval: qrNeedsAttention,
        scheduleMismatch: false,
        missing: false,
        slugOrCode: `/q/${qr.code}`,
        metricSummary: `${scans} lượt quét`,
        createdAt: raw.created_at.toISOString(),
      };
    }

    // promo_code
    const promo = promoById.get(raw.asset_id);
    if (!promo) {
      return {
        id: raw.id,
        assetKind: raw.asset_kind,
        assetId: raw.asset_id,
        assetLabel: raw.asset_label,
        title: raw.asset_label ?? 'Mã giảm giá',
        status: crmRes.available ? 'missing' : 'module_off',
        scheduledAt: null,
        startsAt: null,
        endsAt: null,
        utmCampaign: null,
        utmMatches: true,
        needsApproval: false,
        scheduleMismatch: false,
        missing: crmRes.available,
        slugOrCode: null,
        metricSummary: null,
        createdAt: raw.created_at.toISOString(),
      };
    }
    const isExhausted = promo.maxTotalUses !== null && promo.redemptionCount >= promo.maxTotalUses;
    const expiresAtMs = promo.expiresAt ? Date.parse(promo.expiresAt) : Number.NaN;
    const isExpiredNow =
      !Number.isNaN(expiresAtMs) &&
      expiresAtMs <= now.getTime() &&
      campaign.status !== 'completed' &&
      campaign.status !== 'archived';
    const needsApproval = promo.status !== 'active' || isExhausted || isExpiredNow;
    if (needsApproval) inactivePromoCodes += 1;
    const scheduleMismatch = isPromoMissingCampaignCoverage(
      promo.startsAt,
      promo.expiresAt,
      campaign.starts_at,
      campaign.ends_at,
    );
    if (scheduleMismatch) scheduleMismatchCount += 1;

    return {
      id: raw.id,
      assetKind: raw.asset_kind,
      assetId: raw.asset_id,
      assetLabel: raw.asset_label,
      title: raw.asset_label ?? `${promo.code} - ${promo.name}`,
      status: promo.status,
      scheduledAt: null,
      startsAt: promo.startsAt,
      endsAt: promo.expiresAt,
      utmCampaign: null,
      utmMatches: true,
      needsApproval,
      scheduleMismatch,
      missing: false,
      slugOrCode: promo.code,
      metricSummary:
        promo.maxTotalUses !== null
          ? `${promo.redemptionCount}/${promo.maxTotalUses} lượt dùng`
          : `${promo.redemptionCount} lượt dùng`,
      createdAt: raw.created_at.toISOString(),
    };
  });

  // Deterministic pre-launch readiness checklist.
  const checklist: MarketingCampaignChecklistItem[] = [];
  if (rawItems.length === 0) {
    checklist.push({
      key: 'no_assets_linked',
      severity: 'warning',
      count: 0,
      label: 'Chưa gắn tài sản chiến dịch nào',
      detail: 'Gắn ít nhất một bài mạng xã hội, trang đích, email, quảng cáo hoặc mã giảm giá vào chiến dịch này.',
    });
  }
  if (unapprovedSocialPosts > 0) {
    checklist.push({
      key: 'unapproved_social_posts',
      severity: 'warning',
      count: unapprovedSocialPosts,
      label: `${unapprovedSocialPosts} bài MXH chưa duyệt`,
      detail: 'Hoàn tất duyệt và lên lịch các bài đăng mạng xã hội trước khi mở chiến dịch.',
    });
  }
  if (unapprovedEmailCampaigns > 0) {
    checklist.push({
      key: 'unapproved_email_campaigns',
      severity: 'warning',
      count: unapprovedEmailCampaigns,
      label: `${unapprovedEmailCampaigns} chiến dịch Email chưa duyệt`,
      detail: 'Trình duyệt hoặc duyệt các bản nháp email trước khi lên lịch gửi.',
    });
  }
  if (unapprovedAdsDrafts > 0) {
    checklist.push({
      key: 'unapproved_ads_drafts',
      severity: 'warning',
      count: unapprovedAdsDrafts,
      label: `${unapprovedAdsDrafts} bản nháp Quảng cáo chưa duyệt`,
      detail: 'Chủ doanh nghiệp cần phê duyệt ngân sách quảng cáo trong Hộp thư chờ duyệt.',
    });
  }
  if (landingPageIds.length === 0) {
    checklist.push({
      key: 'missing_landing_page',
      severity: 'info',
      count: 1,
      label: 'Chưa gắn trang đích (/p/...)',
      detail: 'Gắn trang đích để gom đăng ký khách hàng và đo chuyển đổi tập trung theo UTM.',
    });
  } else if (unpublishedLandingPages > 0) {
    checklist.push({
      key: 'unpublished_landing_page',
      severity: 'warning',
      count: unpublishedLandingPages,
      label: `${unpublishedLandingPages} trang đích chưa xuất bản`,
      detail: 'Xuất bản trang đích để khách truy cập từ MXH, Email hoặc mã QR mở được trang.',
    });
  }
  if (promoCodeIds.length === 0) {
    checklist.push({
      key: 'missing_promo_code',
      severity: 'info',
      count: 1,
      label: 'Chưa gắn mã giảm giá',
      detail: 'Nếu chiến dịch có ưu đãi, gắn mã giảm giá CRM để theo dõi lượt dùng và doanh thu.',
    });
  } else if (inactivePromoCodes > 0) {
    checklist.push({
      key: 'inactive_promo_code',
      severity: 'warning',
      count: inactivePromoCodes,
      label: `${inactivePromoCodes} mã giảm giá chưa kích hoạt`,
      detail: 'Kiểm tra trạng thái mã giảm giá trước giờ mở bán để khách áp dụng được.',
    });
  }
  if (inactiveCampaignQrs > 0) {
    checklist.push({
      key: 'inactive_campaign_qr',
      severity: 'warning',
      count: inactiveCampaignQrs,
      label: `${inactiveCampaignQrs} mã QR chiến dịch chưa kích hoạt`,
      detail: 'Kích hoạt lại hoặc thay mã QR đang hoạt động để khách quét mở đúng trang chiến dịch.',
    });
  }
  const unavailableAssets = linkedItems.filter(
    (it) =>
      it.missing ||
      it.status === 'archived' ||
      it.status === 'cancelled' ||
      it.status === 'discarded' ||
      it.status.startsWith('discarded ') ||
      it.status.startsWith('cancelled '),
  ).length;
  if (unavailableAssets > 0) {
    checklist.push({
      key: 'unavailable_assets',
      severity: 'warning',
      count: unavailableAssets,
      label: `${unavailableAssets} tài sản đã hủy, lưu trữ hoặc không còn tồn tại`,
      detail: 'Gỡ hoặc thay thế các tài sản đã hủy, lưu trữ hoặc bị xóa trước khi mở chiến dịch.',
    });
  }
  if (scheduleMismatchCount > 0) {
    checklist.push({
      key: 'schedule_mismatch',
      severity: 'warning',
      count: scheduleMismatchCount,
      label: `${scheduleMismatchCount} mục có lịch ngoài khung chiến dịch`,
      detail: 'Kiểm tra lại ngày chạy/giờ đăng của các tài sản so với khung thời gian chiến dịch.',
    });
  }
  if (utmMismatchCount > 0) {
    checklist.push({
      key: 'utm_mismatch',
      severity: 'warning',
      count: utmMismatchCount,
      label: `${utmMismatchCount} mục khác utm_campaign chuẩn`,
      detail: `Đồng bộ utm_campaign về "${canonicalUtm}" để báo cáo ROI gom đủ số liệu.`,
    });
  }

  // Email metrics come from deduplicated workspace totals so viewers still receive aggregate ROI without per-campaign metadata.
  const emailRecipients = emailRes.data.totals.recipients;
  const emailOpens = emailRes.data.totals.opens;

  const roasByCurrency = buildRoasByCurrency(crmRes.data.revenueByCurrency, adsRes.data.spendByCurrency);
  const roi: MarketingCampaignRoi = {
    fromDay,
    toDay,
    crmAvailable: crmRes.available,
    adsAvailable: adsRes.available,
    emailAvailable: emailRes.available,
    hasConnectedAds: adsRes.data.hasConnectedAds,
    qrScans: totalQrScans,
    leads: crmRes.data.leads,
    bookings: crmRes.data.bookings,
    deals: crmRes.data.deals,
    wonDeals: crmRes.data.wonDeals,
    confirmedOrders: crmRes.data.confirmedOrders,
    promoRedemptions: crmRes.data.promoRedemptions,
    emailRecipients,
    emailOpens,
    revenueByCurrency: crmRes.data.revenueByCurrency,
    adSpendByCurrency: adsRes.data.spendByCurrency,
    roasByCurrency,
  };

  const warningCount = checklist.filter((c) => c.severity === 'warning').length;
  const unapprovedCount = unapprovedSocialPosts + unapprovedEmailCampaigns + unapprovedAdsDrafts;

  return {
    ...toSummary(campaign, counts),
    items: linkedItems,
    checklist,
    warningCount,
    unapprovedCount,
    roi,
  };
}

async function assertAssetExistsInOrg(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed' | 'query'>,
  assetKind: SocialMarketingCampaignAssetKind,
  assetId: string,
): Promise<void> {
  if (assetKind === 'social_post') {
    const row = await ctx.trx
      .selectFrom('ludy_social.post')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', assetId)
      .executeTakeFirst();
    if (!row) throw new DomainError('CAMPAIGN_ASSET_NOT_FOUND', 404, 'Không tìm thấy bài đăng mạng xã hội này');
    return;
  }
  if (assetKind === 'landing_page') {
    const row = await ctx.trx
      .selectFrom('ludy_social.landing_page')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', assetId)
      .executeTakeFirst();
    if (!row) throw new DomainError('CAMPAIGN_ASSET_NOT_FOUND', 404, 'Không tìm thấy trang đích này');
    return;
  }
  if (assetKind === 'campaign_qr') {
    const row = await ctx.trx
      .selectFrom('ludy_social.campaign_qr')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', assetId)
      .executeTakeFirst();
    if (!row) throw new DomainError('CAMPAIGN_ASSET_NOT_FOUND', 404, 'Không tìm thấy mã QR chiến dịch này');
    return;
  }
  if (assetKind === 'email_campaign') {
    const res = await queryEmailWorkspace(ctx, { ids: [assetId] });
    if (!res.available) throw new DomainError('MODULE_DISABLED', 422, 'Ứng dụng Email Marketing chưa được bật');
    if (!res.data.campaigns.some((c) => c.id === assetId)) {
      throw new DomainError('CAMPAIGN_ASSET_NOT_FOUND', 404, 'Không tìm thấy chiến dịch email này');
    }
    return;
  }
  if (assetKind === 'ads_campaign') {
    const today = vietnamToday();
    const res = await queryAdsWorkspace(ctx, { ids: [assetId], fromDay: today, toDay: today });
    if (!res.available) throw new DomainError('MODULE_DISABLED', 422, 'Ứng dụng Quảng cáo chưa được bật');
    if (!res.data.drafts.some((d) => d.id === assetId)) {
      throw new DomainError('CAMPAIGN_ASSET_NOT_FOUND', 404, 'Không tìm thấy bản nháp quảng cáo này');
    }
    return;
  }
  // promo_code
  const today = vietnamToday();
  const res = await queryCrmWorkspace(ctx, {
    landingPageIds: [],
    promoCodeIds: [assetId],
    fromDay: today,
    toDay: today,
  });
  if (!res.available) throw new DomainError('MODULE_DISABLED', 422, 'Ứng dụng CRM chưa được bật');
  if (!res.data.promoCodes.some((p) => p.id === assetId)) {
    throw new DomainError('CAMPAIGN_ASSET_NOT_FOUND', 404, 'Không tìm thấy mã giảm giá này');
  }
}

export const marketingCampaignList = defineQuery({
  name: 'social.campaign.list',
  input: zMarketingCampaignListInput,
  access: ALL,
  handler: async (ctx, input): Promise<MarketingCampaignListOutput> => {
    const limit = input.limit ?? 50;
    const offset = input.offset ?? 0;

    let query = ctx.trx
      .selectFrom('ludy_social.marketing_campaign')
      .select([...CAMPAIGN_COLS])
      .where('org_id', '=', ctx.orgId);

    let countQuery = ctx.trx
      .selectFrom('ludy_social.marketing_campaign')
      .select((eb) => eb.fn.countAll<string>().as('cnt'))
      .where('org_id', '=', ctx.orgId);

    if (input.status) {
      query = query.where('status', '=', input.status);
      countQuery = countQuery.where('status', '=', input.status);
    } else if (!input.includeArchived) {
      query = query.where('status', '<>', 'archived');
      countQuery = countQuery.where('status', '<>', 'archived');
    }

    if (input.search) {
      const escaped = input.search.replace(/[%_\\]/g, '\\$&');
      const pattern = `%${escaped}%`;
      query = query.where((eb) =>
        eb.or([eb('name', 'ilike', pattern), eb('utm_campaign', 'ilike', pattern)]),
      );
      countQuery = countQuery.where((eb) =>
        eb.or([eb('name', 'ilike', pattern), eb('utm_campaign', 'ilike', pattern)]),
      );
    }

    const [rows, totalRes, activeRes] = await Promise.all([
      query
        .orderBy('updated_at', 'desc')
        .orderBy('id', 'desc')
        .limit(limit)
        .offset(offset)
        .execute(),
      countQuery.executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_social.marketing_campaign')
        .select((eb) => eb.fn.countAll<string>().as('cnt'))
        .where('org_id', '=', ctx.orgId)
        .where('status', '<>', 'archived')
        .executeTakeFirst(),
    ]);

    const countsMap = await loadAssetCountsMap(
      ctx,
      rows.map((r) => r.id),
    );
    const totalCount = Number.parseInt(totalRes?.cnt ?? '0', 10) || 0;

    return {
      items: rows.map((row) => toSummary(row, countsMap.get(row.id) ?? emptyAssetCounts())),
      activeCount: Number.parseInt(activeRes?.cnt ?? '0', 10) || 0,
      totalCount,
      hasMore: offset + rows.length < totalCount,
    };
  },
});

export const marketingCampaignGet = defineQuery({
  name: 'social.campaign.get',
  input: z.strictObject({ id: zId }),
  access: ALL,
  handler: async (ctx, input): Promise<{ item: MarketingCampaignDetail }> => {
    const item = await loadCampaignDetail(ctx, input.id);
    return { item };
  },
});

export const marketingCampaignAssetOptions = defineQuery({
  name: 'social.campaign.asset_options',
  input: z.strictObject({}),
  access: EDITORS,
  handler: async (ctx): Promise<MarketingCampaignAssetOptionsOutput> => {
    const today = vietnamToday();
    const scope = await channelScope(ctx);
    const [posts, landingPages, qrs, channels, emailRes, adsRes, crmRes] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_social.post as p')
        .select(['p.id', 'p.title', 'p.body', 'p.status', 'p.scheduled_at'])
        .where('p.org_id', '=', ctx.orgId)
        .where('p.archived_at', 'is', null)
        .where(() => postInScope(scope))
        .orderBy('p.updated_at', 'desc')
        .limit(100)
        .execute(),
      ctx.trx
        .selectFrom('ludy_social.landing_page')
        .select(['id', 'slug', 'title', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('status', '<>', 'archived')
        .orderBy('updated_at', 'desc')
        .limit(100)
        .execute(),
      ctx.trx
        .selectFrom('ludy_social.campaign_qr')
        .select(['id', 'code', 'name', 'status', 'utm_campaign'])
        .where('org_id', '=', ctx.orgId)
        .where('status', '=', 'active')
        .orderBy('updated_at', 'desc')
        .limit(100)
        .execute(),
      ctx.trx
        .selectFrom('ludy_kernel.channel_connection')
        .select(['id', 'provider', 'display_name'])
        .where('org_id', '=', ctx.orgId)
        .where('status', '=', 'active')
        .where('provider', 'in', [...PROVIDERS])
        .where(() => connectionInScope(scope, 'id'))
        .orderBy('display_name', 'asc')
        .limit(50)
        .execute(),
      queryEmailWorkspace(ctx, { ids: [], includePicker: true }),
      queryAdsWorkspace(ctx, { ids: [], fromDay: today, toDay: today, includePicker: true }),
      queryCrmWorkspace(ctx, {
        landingPageIds: [],
        promoCodeIds: [],
        fromDay: today,
        toDay: today,
        includePicker: true,
      }),
    ]);

    return {
      socialPosts: posts.map(
        (p): MarketingCampaignAssetOption => ({
          assetKind: 'social_post',
          assetId: p.id,
          title: (p.title ?? '').trim() || plainLine(p.body, 80) || 'Bài đăng MXH',
          status: p.status,
          detail: p.scheduled_at ? p.scheduled_at.toISOString() : null,
        }),
      ),
      emailCampaigns: emailRes.data.pickerCampaigns.map(
        (e): MarketingCampaignAssetOption => ({
          assetKind: 'email_campaign',
          assetId: e.id,
          title: e.name,
          status: e.status,
          detail: e.utmCampaign,
        }),
      ),
      adsCampaigns: adsRes.data.pickerDrafts.map(
        (a): MarketingCampaignAssetOption => ({
          assetKind: 'ads_campaign',
          assetId: a.id,
          title: a.name,
          status: a.status,
          detail: a.provider,
        }),
      ),
      landingPages: landingPages.map(
        (lp): MarketingCampaignAssetOption => ({
          assetKind: 'landing_page',
          assetId: lp.id,
          title: lp.title,
          status: lp.status,
          detail: `/p/${lp.slug}`,
        }),
      ),
      campaignQrs: qrs.map(
        (qr): MarketingCampaignAssetOption => ({
          assetKind: 'campaign_qr',
          assetId: qr.id,
          title: qr.name,
          status: qr.status,
          detail: `/q/${qr.code} · ${qr.utm_campaign}`,
        }),
      ),
      promoCodes: crmRes.data.pickerPromoCodes.map(
        (p): MarketingCampaignAssetOption => ({
          assetKind: 'promo_code',
          assetId: p.id,
          title: `${p.code} - ${p.name}`,
          status: p.status,
          detail: p.code,
        }),
      ),
      socialChannels: channels.map((c) => ({
        id: c.id,
        provider: c.provider,
        displayName: c.display_name,
      })),
      emailTopics: emailRes.data.topics,
      emailAudiences: emailRes.data.audiences,
      crmAvailable: crmRes.available,
      emailAvailable: emailRes.available,
      adsAvailable: adsRes.available,
    };
  },
});

export const marketingCampaignCreate = defineCommand({
  name: 'social.campaign.create',
  input: zMarketingCampaignCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<{ item: MarketingCampaignSummary }> => {
    const userId = userOf(ctx.actor);
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_social.marketing_campaign:${ctx.orgId}`}, 0))`.execute(ctx.trx);

    const activeRes = await ctx.trx
      .selectFrom('ludy_social.marketing_campaign')
      .select((eb) => eb.fn.countAll<string>().as('cnt'))
      .where('org_id', '=', ctx.orgId)
      .where('status', '<>', 'archived')
      .executeTakeFirst();
    const activeCount = Number.parseInt(activeRes?.cnt ?? '0', 10) || 0;
    if (activeCount >= MARKETING_CAMPAIGN_MAX_ACTIVE) {
      throw new DomainError(
        'CAMPAIGN_LIMIT_REACHED',
        422,
        `Tối đa ${MARKETING_CAMPAIGN_MAX_ACTIVE} chiến dịch đang hoạt động trong một tổ chức. Hãy lưu trữ chiến dịch cũ trước khi tạo thêm`,
      );
    }

    const startsAt = input.startsAt ? new Date(input.startsAt) : null;
    const endsAt = input.endsAt ? new Date(input.endsAt) : null;
    if (startsAt && endsAt && endsAt.getTime() < startsAt.getTime()) {
      throw new DomainError('CAMPAIGN_DATES_INVALID', 422, 'Ngày kết thúc phải sau hoặc bằng ngày bắt đầu');
    }

    const utmCampaign =
      input.utmCampaign ??
      normalizeMarketingCampaignUtm(input.name) ??
      normalizeMarketingCampaignUtm(input.occasionPreset ?? 'campaign') ??
      'campaign';

    let inserted: RawCampaignRow;
    try {
      inserted = await ctx.trx
        .insertInto('ludy_social.marketing_campaign')
        .values({
          org_id: ctx.orgId,
          name: input.name,
          status: input.status ?? 'draft',
          occasion_preset: input.occasionPreset ?? null,
          utm_campaign: utmCampaign,
          goal_summary: input.goalSummary?.trim() ? input.goalSummary.trim() : null,
          starts_at: startsAt,
          ends_at: endsAt,
          budget_amount: input.budgetAmount ? money(input.budgetAmount).toFixed(4) : null,
          currency: input.currency ?? 'VND',
          archived_at: null,
          created_by: userId,
          updated_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning([...CAMPAIGN_COLS])
        .executeTakeFirstOrThrow();
    } catch (error: unknown) {
      const err = error as { code?: string; constraint?: string };
      if (err.code === '23505' && err.constraint === ACTIVE_UTM_UNIQUE_INDEX) {
        throw new DomainError(
          'CAMPAIGN_UTM_TAKEN',
          409,
          `Mã utm_campaign "${utmCampaign}" đang được dùng cho một chiến dịch khác`,
        );
      }
      throw error;
    }

    ctx.audit({
      id: inserted.id,
      utmCampaign: inserted.utm_campaign,
      status: inserted.status,
      occasionPreset: inserted.occasion_preset,
    });

    return { item: toSummary(inserted, emptyAssetCounts()) };
  },
});

export const marketingCampaignUpdate = defineCommand({
  name: 'social.campaign.update',
  input: zMarketingCampaignUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'social.marketing_campaign', id: input.id }),
  handler: async (ctx, input): Promise<{ item: MarketingCampaignSummary }> => {
    const userId = userOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_social.marketing_campaign')
      .select([...CAMPAIGN_COLS])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();

    if (!existing) {
      throw new DomainError('CAMPAIGN_NOT_FOUND', 404, 'Không tìm thấy chiến dịch này');
    }
    if (existing.status === 'archived') {
      throw new DomainError('CAMPAIGN_ARCHIVED', 409, 'Chiến dịch đã lưu trữ; hãy khôi phục trước khi chỉnh sửa');
    }

    const nextStartsAt =
      input.startsAt !== undefined ? (input.startsAt ? new Date(input.startsAt) : null) : existing.starts_at;
    const nextEndsAt =
      input.endsAt !== undefined ? (input.endsAt ? new Date(input.endsAt) : null) : existing.ends_at;
    if (nextStartsAt && nextEndsAt && nextEndsAt.getTime() < nextStartsAt.getTime()) {
      throw new DomainError('CAMPAIGN_DATES_INVALID', 422, 'Ngày kết thúc phải sau hoặc bằng ngày bắt đầu');
    }

    const nextUtm = input.utmCampaign ?? existing.utm_campaign;
    let updated: RawCampaignRow;
    try {
      updated = await ctx.trx
        .updateTable('ludy_social.marketing_campaign')
        .set({
          name: input.name ?? existing.name,
          status: input.status ?? existing.status,
          occasion_preset: input.occasionPreset !== undefined ? input.occasionPreset : existing.occasion_preset,
          utm_campaign: nextUtm,
          goal_summary:
            input.goalSummary !== undefined
              ? input.goalSummary?.trim()
                ? input.goalSummary.trim()
                : null
              : existing.goal_summary,
          starts_at: nextStartsAt,
          ends_at: nextEndsAt,
          budget_amount:
            input.budgetAmount !== undefined
              ? input.budgetAmount
                ? money(input.budgetAmount).toFixed(4)
                : null
              : existing.budget_amount,
          currency: input.currency ?? existing.currency,
          updated_by: userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returning([...CAMPAIGN_COLS])
        .executeTakeFirstOrThrow();
    } catch (error: unknown) {
      const err = error as { code?: string; constraint?: string };
      if (err.code === '23505' && err.constraint === ACTIVE_UTM_UNIQUE_INDEX) {
        throw new DomainError(
          'CAMPAIGN_UTM_TAKEN',
          409,
          `Mã utm_campaign "${nextUtm}" đang được dùng cho một chiến dịch khác`,
        );
      }
      throw error;
    }

    ctx.audit({
      id: updated.id,
      utmCampaign: updated.utm_campaign,
      status: updated.status,
    });

    const countsMap = await loadAssetCountsMap(ctx, [updated.id]);
    return { item: toSummary(updated, countsMap.get(updated.id) ?? emptyAssetCounts()) };
  },
});

export const marketingCampaignArchive = defineCommand({
  name: 'social.campaign.archive',
  input: zMarketingCampaignArchiveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'social.marketing_campaign', id: input.id }),
  handler: async (ctx, input): Promise<{ item: MarketingCampaignSummary }> => {
    const userId = userOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_social.marketing_campaign')
      .select([...CAMPAIGN_COLS])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();

    if (!existing) {
      throw new DomainError('CAMPAIGN_NOT_FOUND', 404, 'Không tìm thấy chiến dịch này');
    }

    if (input.archived === (existing.status === 'archived')) {
      const countsMap = await loadAssetCountsMap(ctx, [existing.id]);
      return { item: toSummary(existing, countsMap.get(existing.id) ?? emptyAssetCounts()) };
    }

    if (!input.archived && existing.status === 'archived') {
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_social.marketing_campaign:${ctx.orgId}`}, 0))`.execute(ctx.trx);
      const activeRes = await ctx.trx
        .selectFrom('ludy_social.marketing_campaign')
        .select((eb) => eb.fn.countAll<string>().as('cnt'))
        .where('org_id', '=', ctx.orgId)
        .where('status', '<>', 'archived')
        .executeTakeFirst();
      const activeCount = Number.parseInt(activeRes?.cnt ?? '0', 10) || 0;
      if (activeCount >= MARKETING_CAMPAIGN_MAX_ACTIVE) {
        throw new DomainError(
          'CAMPAIGN_LIMIT_REACHED',
          422,
          `Tối đa ${MARKETING_CAMPAIGN_MAX_ACTIVE} chiến dịch đang hoạt động trong một tổ chức`,
        );
      }
    }

    let updated: RawCampaignRow;
    try {
      updated = await ctx.trx
        .updateTable('ludy_social.marketing_campaign')
        .set({
          status: input.archived ? 'archived' : 'draft',
          archived_at: input.archived ? ctx.now : null,
          updated_by: userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returning([...CAMPAIGN_COLS])
        .executeTakeFirstOrThrow();
    } catch (error: unknown) {
      const err = error as { code?: string; constraint?: string };
      if (err.code === '23505' && err.constraint === ACTIVE_UTM_UNIQUE_INDEX) {
        throw new DomainError(
          'CAMPAIGN_UTM_TAKEN',
          409,
          `Không thể khôi phục vì mã utm_campaign "${existing.utm_campaign}" đang được dùng bởi chiến dịch khác`,
        );
      }
      throw error;
    }

    ctx.audit({ id: updated.id, archived: input.archived });
    const countsMap = await loadAssetCountsMap(ctx, [updated.id]);
    return { item: toSummary(updated, countsMap.get(updated.id) ?? emptyAssetCounts()) };
  },
});

export const marketingCampaignLinkItem = defineCommand({
  name: 'social.campaign.link_item',
  input: zMarketingCampaignLinkItemInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'social.marketing_campaign', id: input.campaignId }),
  handler: async (ctx, input): Promise<{ item: MarketingCampaignLinkedItem }> => {
    const userId = userOf(ctx.actor);
    const campaign = await ctx.trx
      .selectFrom('ludy_social.marketing_campaign')
      .select(['id', 'status', 'utm_campaign', 'starts_at', 'ends_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.campaignId)
      .forUpdate()
      .executeTakeFirst();
    if (!campaign) {
      throw new DomainError('CAMPAIGN_NOT_FOUND', 404, 'Không tìm thấy chiến dịch này');
    }
    if (campaign.status === 'archived') {
      throw new DomainError('CAMPAIGN_ARCHIVED', 409, 'Chiến dịch đã lưu trữ; hãy khôi phục trước khi gắn tài sản');
    }

    const postScope =
      input.assetKind === 'social_post' ? await refusePostOutside(ctx, input.assetId) : null;
    await assertAssetExistsInOrg(ctx, input.assetKind, input.assetId);

    const cntRes = await ctx.trx
      .selectFrom('ludy_social.marketing_campaign_item')
      .select((eb) => eb.fn.countAll<string>().as('cnt'))
      .where('org_id', '=', ctx.orgId)
      .where('campaign_id', '=', campaign.id)
      .executeTakeFirst();
    if ((Number.parseInt(cntRes?.cnt ?? '0', 10) || 0) >= MARKETING_CAMPAIGN_MAX_ITEMS) {
      throw new DomainError(
        'CAMPAIGN_ITEMS_LIMIT_REACHED',
        422,
        `Mỗi chiến dịch chỉ gắn được tối đa ${MARKETING_CAMPAIGN_MAX_ITEMS} tài sản`,
      );
    }

    let inserted: RawCampaignItemRow;
    try {
      inserted = await ctx.trx
        .insertInto('ludy_social.marketing_campaign_item')
        .values({
          org_id: ctx.orgId,
          campaign_id: campaign.id,
          asset_kind: input.assetKind,
          asset_id: input.assetId,
          asset_label: input.assetLabel?.trim() ? input.assetLabel.trim() : null,
          linked_by: userId,
          created_at: ctx.now,
        })
        .returning(['id', 'campaign_id', 'asset_kind', 'asset_id', 'asset_label', 'created_at'])
        .executeTakeFirstOrThrow();
    } catch (error: unknown) {
      const err = error as { code?: string; constraint?: string };
      if (err.code === '23505') {
        throw new DomainError('CAMPAIGN_ITEM_ALREADY_LINKED', 409, 'Tài sản này đã được gắn vào chiến dịch');
      }
      throw error;
    }

    ctx.audit({
      campaignId: campaign.id,
      itemId: inserted.id,
      assetKind: inserted.asset_kind,
      assetId: inserted.asset_id,
    });

    // Return lightweight resolved item without running full cross-module ROI aggregation inside the write lock.
    const canonicalUtm = campaign.utm_campaign.trim().toLowerCase();
    let title = inserted.asset_label ?? 'Tài sản chiến dịch';
    let status = 'linked';
    let slugOrCode: string | null = null;
    let detectedUtm: string | null = null;
    let needsApproval = false;
    let scheduledAt: string | null = null;
    let startsAt: string | null = null;
    let endsAt: string | null = null;

    if (inserted.asset_kind === 'social_post') {
      const [post, variants] = await Promise.all([
        ctx.trx
          .selectFrom('ludy_social.post')
          .select(['title', 'body', 'status', 'scheduled_at', 'link_url'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', inserted.asset_id)
          .executeTakeFirst(),
        ctx.trx
          .selectFrom('ludy_social.post_variant')
          .select(['status'])
          .where('org_id', '=', ctx.orgId)
          .where('post_id', '=', inserted.asset_id)
          .where(() => connectionInScope(postScope, 'channel_connection_id'))
          .execute(),
      ]);
      if (post) {
        title = inserted.asset_label ?? ((post.title ?? '').trim() || plainLine(post.body, 80) || 'Bài đăng MXH');
        status = post.status;
        scheduledAt = post.scheduled_at ? post.scheduled_at.toISOString() : null;
        detectedUtm = extractUtmCampaignFromUrl(post.link_url);
        const activeVariants = variants.filter((v) => v.status !== 'cancelled');
        needsApproval =
          activeVariants.length === 0
            ? post.status === 'draft'
            : activeVariants.some(
                (v) =>
                  v.status === 'draft' ||
                  v.status === 'in_review' ||
                  v.status === 'changes_requested' ||
                  v.status === 'rejected',
              );
      }
    } else if (inserted.asset_kind === 'landing_page') {
      const lp = await ctx.trx
        .selectFrom('ludy_social.landing_page')
        .select(['slug', 'title', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', inserted.asset_id)
        .executeTakeFirst();
      if (lp) {
        title = inserted.asset_label ?? lp.title;
        status = lp.status;
        slugOrCode = `/p/${lp.slug}`;
        needsApproval = lp.status !== 'published';
      }
    } else if (inserted.asset_kind === 'campaign_qr') {
      const qr = await ctx.trx
        .selectFrom('ludy_social.campaign_qr')
        .select(['code', 'name', 'status', 'utm_campaign'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', inserted.asset_id)
        .executeTakeFirst();
      if (qr) {
        title = inserted.asset_label ?? qr.name;
        status = qr.status;
        slugOrCode = `/q/${qr.code}`;
        detectedUtm = qr.utm_campaign.trim().toLowerCase();
        needsApproval = qr.status !== 'active';
      }
    } else if (inserted.asset_kind === 'email_campaign') {
      const res = await queryEmailWorkspace(ctx, { ids: [inserted.asset_id] });
      const email = res.data.campaigns.find((c) => c.id === inserted.asset_id);
      if (email) {
        title = inserted.asset_label ?? email.name;
        status = email.status;
        scheduledAt = email.scheduledAt ?? email.sentAt;
        detectedUtm = email.utmCampaign ? email.utmCampaign.trim().toLowerCase() : null;
        needsApproval = email.status === 'draft' || email.status === 'in_review';
      }
    } else if (inserted.asset_kind === 'ads_campaign') {
      const today = vietnamToday(ctx.now);
      const res = await queryAdsWorkspace(ctx, { ids: [inserted.asset_id], fromDay: today, toDay: today });
      const draft = res.data.drafts.find((d) => d.id === inserted.asset_id);
      if (draft) {
        title = inserted.asset_label ?? draft.name;
        status = draft.launchState ?? draft.status;
        startsAt = draft.startOn;
        endsAt = draft.endOn;
        detectedUtm = extractUtmCampaignFromUrl(draft.linkUrl);
        needsApproval = draft.status === 'draft' || draft.status === 'pending_approval';
      }
    } else if (inserted.asset_kind === 'promo_code') {
      const today = vietnamToday(ctx.now);
      const res = await queryCrmWorkspace(ctx, {
        landingPageIds: [],
        promoCodeIds: [inserted.asset_id],
        fromDay: today,
        toDay: today,
      });
      const promo = res.data.promoCodes.find((p) => p.id === inserted.asset_id);
      if (promo) {
        title = inserted.asset_label ?? `${promo.code} - ${promo.name}`;
        status = promo.status;
        slugOrCode = promo.code;
        startsAt = promo.startsAt;
        endsAt = promo.expiresAt;
        needsApproval = promo.status !== 'active';
      }
    }

    const utmMatches = detectedUtm === null || detectedUtm === canonicalUtm;
    const scheduleMismatch =
      inserted.asset_kind === 'ads_campaign'
        ? isDateSpanOutsideCampaignWindow(startsAt, endsAt, campaign.starts_at, campaign.ends_at)
        : inserted.asset_kind === 'promo_code'
          ? isPromoMissingCampaignCoverage(startsAt, endsAt, campaign.starts_at, campaign.ends_at)
          : isOutsideCampaignWindow(scheduledAt ?? startsAt, campaign.starts_at, campaign.ends_at) ||
            isOutsideCampaignWindow(endsAt, campaign.starts_at, campaign.ends_at);

    return {
      item: {
        id: inserted.id,
        assetKind: inserted.asset_kind,
        assetId: inserted.asset_id,
        assetLabel: inserted.asset_label,
        title,
        status,
        scheduledAt,
        startsAt,
        endsAt,
        utmCampaign: detectedUtm,
        utmMatches,
        needsApproval,
        scheduleMismatch,
        missing: false,
        slugOrCode,
        metricSummary: null,
        createdAt: inserted.created_at.toISOString(),
      },
    };
  },
});

export const marketingCampaignUnlinkItem = defineCommand({
  name: 'social.campaign.unlink_item',
  input: zMarketingCampaignUnlinkItemInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'social.marketing_campaign', id: input.campaignId }),
  handler: async (ctx, input): Promise<{ removed: boolean; itemId: string }> => {
    userOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_social.marketing_campaign_item')
      .select(['id', 'asset_kind', 'asset_id'])
      .where('org_id', '=', ctx.orgId)
      .where('campaign_id', '=', input.campaignId)
      .where('id', '=', input.itemId)
      .forUpdate()
      .executeTakeFirst();

    if (!existing) {
      throw new DomainError('CAMPAIGN_ITEM_NOT_FOUND', 404, 'Không tìm thấy liên kết tài sản này trong chiến dịch');
    }

    // Reauthorize every linked asset kind under caller scope before deletion so restricted
    // channel or legal-entity members cannot unlink assets outside their scope.
    const wholeOrgEntities = await isWholeOrgEntityScope(ctx.trx);
    const isOrgAdmin = ctx.role === 'owner' || ctx.role === 'admin';
    const today = vietnamToday(ctx.now);

    if (existing.asset_kind === 'social_post') {
      await refusePostOutside(ctx, existing.asset_id);
    } else if (existing.asset_kind === 'ads_campaign') {
      const adsRes = await queryAdsWorkspace(ctx, { ids: [existing.asset_id], fromDay: today, toDay: today });
      if (!adsRes.available) {
        if (!(wholeOrgEntities && isOrgAdmin)) {
          throw new DomainError(
            'FORBIDDEN',
            403,
            'Bạn không có quyền gỡ liên kết quảng cáo ngoài phạm vi đơn vị pháp lý hoặc khi ứng dụng Quảng cáo đang tắt',
          );
        }
      } else if (!adsRes.data.drafts.some((d) => d.id === existing.asset_id) && !wholeOrgEntities) {
        throw new DomainError(
          'FORBIDDEN',
          403,
          'Bạn không có quyền gỡ chiến dịch quảng cáo thuộc đơn vị pháp lý khác',
        );
      }
    } else if (existing.asset_kind === 'email_campaign') {
      const emailRes = await queryEmailWorkspace(ctx, { ids: [existing.asset_id] });
      if (!emailRes.available) {
        if (!(wholeOrgEntities && isOrgAdmin)) {
          throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền gỡ liên kết email khi ứng dụng Email đang tắt');
        }
      } else if (!emailRes.data.campaigns.some((c) => c.id === existing.asset_id) && !wholeOrgEntities) {
        throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền gỡ chiến dịch email ngoài phạm vi');
      }
    } else if (existing.asset_kind === 'promo_code') {
      const crmRes = await queryCrmWorkspace(ctx, {
        landingPageIds: [],
        promoCodeIds: [existing.asset_id],
        fromDay: today,
        toDay: today,
      });
      if (!crmRes.available) {
        if (!(wholeOrgEntities && isOrgAdmin)) {
          throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền gỡ mã giảm giá khi ứng dụng CRM đang tắt');
        }
      } else if (!crmRes.data.promoCodes.some((p) => p.id === existing.asset_id) && !wholeOrgEntities) {
        throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền gỡ mã giảm giá ngoài phạm vi');
      }
    }

    await ctx.trx
      .deleteFrom('ludy_social.marketing_campaign_item')
      .where('org_id', '=', ctx.orgId)
      .where('campaign_id', '=', input.campaignId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      campaignId: input.campaignId,
      itemId: existing.id,
      assetKind: existing.asset_kind,
      assetId: existing.asset_id,
    });
    return { removed: true, itemId: existing.id };
  },
});

export const marketingCampaignAiStatus = defineQuery({
  name: 'social.campaign.ai_status',
  input: z.strictObject({ campaignId: zId }),
  access: EDITORS,
  handler: async (
    ctx,
    input,
  ): Promise<{
    campaignId: string;
    campaignName: string;
    status: SocialMarketingCampaignStatus;
    utmCampaign: string;
    occasionPreset: SocialMarketingCampaignPreset | null;
    goalSummary: string | null;
    aiStopped: boolean;
    aiAutoDraftOff: boolean;
    aiBudgetSpent: boolean;
    brandVoice: { description: string; useWords: string[]; avoidWords: string[] } | null;
  }> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới yêu cầu đồng nghiệp AI soạn bộ bản nháp');
    }
    const [campaign, aiGateRes, voice] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_social.marketing_campaign')
        .select(['id', 'name', 'status', 'utm_campaign', 'occasion_preset', 'goal_summary'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.campaignId)
        .executeTakeFirst(),
      sql<{ ai_stopped: boolean; auto_draft_off: boolean; budget_spent: boolean }>`
        SELECT
          (
            ludy_kernel.global_kill_switch_on('ai')
            OR EXISTS (
              SELECT 1 FROM ludy_kernel.kill_switch k
              WHERE k.org_id = ${ctx.orgId}::uuid
                AND k.released_at IS NULL
                AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'social'))
            )
          ) AS ai_stopped,
          (
            NOT coalesce(
              (SELECT cs.auto_draft FROM ludy_kernel.conversation_setting cs WHERE cs.org_id = ${ctx.orgId}::uuid),
              true
            )
          ) AS auto_draft_off,
          ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'social', NULL::uuid) AS budget_spent
      `.execute(ctx.trx),
      ctx.trx
        .selectFrom('ludy_social.brand_voice')
        .select(['description', 'use_words', 'avoid_words'])
        .where('org_id', '=', ctx.orgId)
        .where('channel_connection_id', 'is', null)
        .orderBy('updated_at', 'desc')
        .limit(1)
        .executeTakeFirst(),
    ]);

    if (!campaign) {
      throw new DomainError('CAMPAIGN_NOT_FOUND', 404, 'Không tìm thấy chiến dịch này');
    }

    const gate = aiGateRes.rows[0];
    return {
      campaignId: campaign.id,
      campaignName: campaign.name,
      status: campaign.status,
      utmCampaign: campaign.utm_campaign,
      occasionPreset: campaign.occasion_preset,
      goalSummary: campaign.goal_summary,
      aiStopped: gate?.ai_stopped === true,
      aiAutoDraftOff: gate?.auto_draft_off === true,
      aiBudgetSpent: gate?.budget_spent === true,
      brandVoice: voice
        ? {
            description: voice.description,
            useWords: voice.use_words,
            avoidWords: voice.avoid_words,
          }
        : null,
    };
  },
});

export const marketingCampaignRoiBriefSource = defineQuery({
  name: 'social.campaign.roi_brief_source',
  input: zMarketingCampaignRoiBriefInput,
  access: EDITORS,
  handler: async (ctx, input): Promise<CampaignRoiBriefSourceOutput> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới yêu cầu tóm tắt ROI từ đồng nghiệp AI');
    }
    const language = input.language ?? 'vi';
    const [gateRes, detail] = await Promise.all([
      sql<{ ai_stopped: boolean; auto_draft_off: boolean; budget_spent: boolean }>`
        SELECT
          (
            ludy_kernel.global_kill_switch_on('ai')
            OR EXISTS (
              SELECT 1 FROM ludy_kernel.kill_switch k
              WHERE k.org_id = ${ctx.orgId}::uuid
                AND k.released_at IS NULL
                AND (k.scope = 'org' OR (k.scope = 'module' AND k.target IN ('social', 'crm')))
            )
          ) AS ai_stopped,
          (
            NOT coalesce(
              (SELECT cs.auto_draft FROM ludy_kernel.conversation_setting cs WHERE cs.org_id = ${ctx.orgId}::uuid),
              true
            )
          ) AS auto_draft_off,
          ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'social', NULL::uuid) AS budget_spent
      `.execute(ctx.trx),
      loadCampaignDetail(ctx, input.campaignId),
    ]);

    const gate = gateRes.rows[0];
    const det = buildDeterministicCampaignRoiBrief({
      campaignName: detail.name,
      utmCampaign: detail.utmCampaign,
      roi: detail.roi,
      warningCount: detail.warningCount,
      language,
    });

    return {
      campaignId: detail.id,
      campaignName: plainLine(detail.name, 160),
      utmCampaign: detail.utmCampaign,
      occasionPreset: detail.occasionPreset,
      status: detail.status,
      language,
      aiStopped: gate?.ai_stopped === true,
      aiAutoDraftOff: gate?.auto_draft_off === true,
      aiBudgetSpent: gate?.budget_spent === true,
      warningCount: detail.warningCount,
      unapprovedCount: detail.unapprovedCount,
      roi: detail.roi,
      allowedFigures: collectCampaignRoiFigures(detail.roi, detail.warningCount),
      deterministicSummary: det.summary,
      deterministicTakeaways: det.takeaways,
    };
  },
});

export const zMcpCampaignsInput = z.strictObject({
  status: z.enum(['draft', 'ready', 'active', 'completed']).optional(),
  limit: z.number().int().min(1).max(MCP_CAMPAIGNS_MAX).default(MCP_CAMPAIGNS_DEFAULT),
});

export const mcpMarketingCampaigns = defineQuery({
  name: 'social.mcp.campaigns',
  input: zMcpCampaignsInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpMarketingCampaignsOutput> => {
    requireMcpGrant(ctx, { companyOnly: true });

    let q = ctx.trx
      .selectFrom('ludy_social.marketing_campaign')
      .select([...CAMPAIGN_COLS])
      .where('org_id', '=', ctx.orgId)
      .where('status', '<>', 'archived');

    if (input.status) {
      q = q.where('status', '=', input.status);
    }

    const rows = await q
      .orderBy('updated_at', 'desc')
      .orderBy('id', 'desc')
      .limit(input.limit + 1)
      .execute();

    const truncated = rows.length > input.limit;
    const page = rows.slice(0, input.limit);
    const countsMap = await loadAssetCountsMap(
      ctx,
      page.map((r) => r.id),
    );

    return {
      campaigns: page.map(
        (r): McpMarketingCampaignItem => ({
          id: r.id,
          name: plainLine(r.name, 160),
          status: r.status,
          occasionPreset: r.occasion_preset,
          utmCampaign: r.utm_campaign,
          goalSummary: r.goal_summary ? plainLine(r.goal_summary, 400) : null,
          startsAt: r.starts_at ? r.starts_at.toISOString() : null,
          endsAt: r.ends_at ? r.ends_at.toISOString() : null,
          budgetAmount: r.budget_amount !== null ? formatDecimalFixed(money(r.budget_amount)) : null,
          currency: r.currency,
          assetCounts: countsMap.get(r.id) ?? emptyAssetCounts(),
          createdAt: r.created_at.toISOString(),
          updatedAt: r.updated_at.toISOString(),
        }),
      ),
      truncated,
      tainted: true,
    };
  },
});

export const marketingCampaignAssertKitCapacity = defineCommand({
  name: 'social.campaign.assert_kit_capacity',
  input: z.strictObject({
    campaignId: zId,
    plannedItemCount: z.number().int().min(1).max(10),
  }),
  risk: 'R0',
  sideEffect: 'none',
  access: EDITORS,
  writes: [],
  handler: async (ctx, input): Promise<{ ok: true; remainingSlots: number }> => {
    const campaign = await ctx.trx
      .selectFrom('ludy_social.marketing_campaign')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.campaignId)
      .executeTakeFirst();
    if (!campaign) {
      throw new DomainError('CAMPAIGN_NOT_FOUND', 404, 'Không tìm thấy chiến dịch');
    }
    if (campaign.status === 'archived') {
      throw new DomainError('CAMPAIGN_ARCHIVED', 409, 'Chiến dịch đã lưu trữ không thể lưu thêm bản nháp');
    }
    const countRow = await ctx.trx
      .selectFrom('ludy_social.marketing_campaign_item')
      .select(sql<string>`count(*)::text`.as('cnt'))
      .where('org_id', '=', ctx.orgId)
      .where('campaign_id', '=', input.campaignId)
      .executeTakeFirst();
    const currentCount = Number(countRow?.cnt ?? 0);
    if (currentCount + input.plannedItemCount > MARKETING_CAMPAIGN_MAX_ITEMS) {
      throw new DomainError(
        'CAMPAIGN_ITEMS_LIMIT_REACHED',
        422,
        `Chiến dịch chỉ còn chỗ cho ${Math.max(0, MARKETING_CAMPAIGN_MAX_ITEMS - currentCount)} tài sản; hãy bỏ bớt mục hoặc gỡ tài sản cũ trước khi lưu bộ bản nháp.`,
      );
    }
    return {
      ok: true,
      remainingSlots: MARKETING_CAMPAIGN_MAX_ITEMS - currentCount,
    };
  },
});

export const marketingCampaignCommands = [
  marketingCampaignCreate,
  marketingCampaignUpdate,
  marketingCampaignArchive,
  marketingCampaignLinkItem,
  marketingCampaignUnlinkItem,
  marketingCampaignAssertKitCapacity,
];

export const marketingCampaignQueries = [
  marketingCampaignList,
  marketingCampaignGet,
  marketingCampaignAssetOptions,
  marketingCampaignAiStatus,
  marketingCampaignRoiBriefSource,
  mcpMarketingCampaigns,
];
