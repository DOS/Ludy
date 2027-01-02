// SPDX-License-Identifier: AGPL-3.0-only
// Cross-Channel Attribution and UTM-to-Revenue Funnel Report with Uy Monthly Brief (#12390, Wave F4):
// - Automatic party-level first/last touch capture (`recordPartyAttributionTouch`, `crm.attribution.record`)
//   and immutable deal-creation attribution snapshots (`snapshotDealAttribution`).
// - `crm.attribution.report` (`access: ALL`): bounded 30/90/365-day UTM-to-revenue funnel
//   (`Leads -> Deals -> Won Deals -> Confirmed Sales Order Revenue -> Conversion %`), strictly grouped by
//   currency using SQL NUMERIC and decimal.js (never summing distinct currencies, zero NaN/Infinity), with
//   optional ad spend & ROAS when the `ads` app is enabled and accounts are connected.
// - `crm.attribution.brief_source` (`access: EDITORS`): refuses viewers/non-users, enforces all AI kill switches
//   (global AI kill switch, org/crm/social kill switches, conversation_setting.auto_draft, and AI budget meter),
//   and returns strictly zero-PII numeric aggregates plus deterministic VI/EN fallback parity for Uy's monthly brief.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  ATTRIBUTION_CLICK_ID_KINDS,
  ATTRIBUTION_REPORT_MAX_ROWS,
  ATTRIBUTION_SOURCE_KINDS,
  hasAnyPublicUtm,
  sanitizeClickIdPair,
  sanitizePublicUtmPayload,
  sanitizeSourceRefId,
  vietnamToday,
  zAttributionBriefQuery,
  zAttributionRecordFromConversationInput,
  zAttributionRecordInput,
  zAttributionReportQuery,
  zId,
  type AttributionChannelRow,
  type AttributionClickIdKind,
  type AttributionCurrencyRevenue,
  type AttributionCurrencyRoas,
  type AttributionCurrencySpend,
  type AttributionDays,
  type AttributionModel,
  type AttributionReport,
  type AttributionSourceKind,
  type CampaignQrOfflineAttribution,
  type CampaignQrOfflineAttributionCampaign,
  type CampaignQrPlacement,
  type PublicUtmFields,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { Decimal, money, type DecimalValue } from '@ludy/l10n-vn';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import { computeReferralRoiSummaryInTrx } from './referrals.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const SOURCE_KIND_SET = new Set<string>(ATTRIBUTION_SOURCE_KINDS);

export interface AttributionBriefAggregateRow {
  sourceKind: AttributionSourceKind;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  leads: number;
  deals: number;
  wonDeals: number;
  conversionPct: string;
  revenueByCurrency: AttributionCurrencyRevenue[];
  adSpendByCurrency: AttributionCurrencySpend[];
  roasByCurrency: AttributionCurrencyRoas[];
}

export interface AttributionBriefSourceOutput {
  days: AttributionDays;
  model: AttributionModel;
  from: string;
  to: string;
  language: 'vi' | 'en';
  aiStopped: boolean;
  aiAutoDraftOff: boolean;
  aiBudgetSpent: boolean;
  hasConnectedAds: boolean;
  totals: AttributionReport['totals'];
  topRows: AttributionBriefAggregateRow[];
  offlineQr?: CampaignQrOfflineAttribution;
  allowedFigures: string[];
  deterministicSummary: string;
  deterministicTakeaways: string[];
}

export function parseStoredAttributionJson(raw: unknown): PublicUtmFields {
  if (!raw) return sanitizePublicUtmPayload(null);
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      return sanitizePublicUtmPayload(parsed as Record<string, unknown>);
    } catch {
      return sanitizePublicUtmPayload(null);
    }
  }
  if (typeof raw === 'object') {
    return sanitizePublicUtmPayload(raw as Record<string, unknown>);
  }
  return sanitizePublicUtmPayload(null);
}

export function parseStoredAttributionPair(raw: unknown): {
  first: PublicUtmFields;
  last: PublicUtmFields | null;
} {
  let obj: Record<string, unknown> | null = null;
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') obj = parsed as Record<string, unknown>;
    } catch {
      obj = null;
    }
  } else if (raw && typeof raw === 'object') {
    obj = raw as Record<string, unknown>;
  }
  const first = sanitizePublicUtmPayload(obj);
  const rawLast = obj?.last;
  if (rawLast && typeof rawLast === 'object') {
    const last = sanitizePublicUtmPayload(rawLast as Record<string, unknown>);
    const differs =
      last.utmSource !== first.utmSource ||
      last.utmMedium !== first.utmMedium ||
      last.utmCampaign !== first.utmCampaign ||
      last.utmContent !== first.utmContent ||
      last.referrerHost !== first.referrerHost ||
      (last.clickId ?? null) !== (first.clickId ?? null) ||
      (last.clickIdKind ?? null) !== (first.clickIdKind ?? null);
    if (hasAnyPublicUtm(last) && differs) {
      return { first, last };
    }
  }
  return { first, last: null };
}

export function deriveSourceKindFromConversation(params: {
  provider: string | null | undefined;
  referralAdId?: string | null | undefined;
  leadFormId?: string | null | undefined;
  campaignId?: string | null | undefined;
}): AttributionSourceKind {
  const provider = (params.provider ?? '').toLowerCase();
  if (provider === 'landing_page') return 'landing_page';
  if (provider === 'bio_inquiry' || provider === 'bio_page') return 'bio_page';
  if (provider === 'web_chat') return 'web_chat';
  if (params.referralAdId || params.leadFormId) return 'meta_ads';
  if (params.campaignId || provider === 'email') return 'email_campaign';
  if (
    provider === 'facebook_page' ||
    provider === 'instagram' ||
    provider === 'zalo_oa' ||
    provider === 'whatsapp' ||
    provider === 'telegram' ||
    provider === 'threads' ||
    provider === 'youtube' ||
    provider === 'google_business' ||
    provider === 'tiktok_shop'
  ) {
    return 'social_inbox';
  }
  return 'direct';
}

function isAttributionSourceKind(value: string | null | undefined): value is AttributionSourceKind {
  return typeof value === 'string' && SOURCE_KIND_SET.has(value);
}

function formatDecimalFixed(value: DecimalValue): string {
  const fixed = value.toFixed();
  if (!fixed.includes('.')) return fixed;
  return fixed.replace(/\.?0+$/, '') || '0';
}

function shiftIsoDay(day: string, deltaDays: number): string {
  const ms = Date.parse(`${day}T00:00:00Z`) + deltaDays * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

function safeConversionPct(wonDeals: number, leads: number): string {
  if (leads <= 0 || wonDeals <= 0) return '0.0';
  const clampedWon = Math.min(wonDeals, leads);
  const pct = new Decimal(clampedWon).times(100).div(leads).toDecimalPlaces(1);
  if (!pct.isFinite()) return '0.0';
  return pct.toFixed(1);
}

function safeRoas(revenue: DecimalValue, spend: DecimalValue): string | null {
  if (!spend.isFinite() || spend.lte(0)) return null;
  if (!revenue.isFinite()) return null;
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
    if (d.isZero()) return '0';
    return formatDecimalFixed(d);
  } catch {
    return null;
  }
}

export interface RecordPartyTouchParams {
  partyId: string;
  sourceKind: AttributionSourceKind;
  sourceRefId?: string | null | undefined;
  utmSource?: unknown;
  utmMedium?: unknown;
  utmCampaign?: unknown;
  utmContent?: unknown;
  referrerHost?: unknown;
  clickId?: unknown;
  clickIdKind?: unknown;
  fbclid?: unknown;
  gclid?: unknown;
  ttclid?: unknown;
  touchedAt?: Date | undefined;
}

/**
 * Records or updates a contact's first-touch (immutable once created) and last-touch attribution rows.
 * Safe to invoke multiple times or out-of-order: `first` uses ON CONFLICT DO NOTHING, and `last` updates
 * only when the incoming touch is at or after the existing `touched_at`.
 */
export async function recordPartyAttributionTouch(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  params: RecordPartyTouchParams,
): Promise<{ recorded: boolean }> {
  const utm = sanitizePublicUtmPayload({
    utmSource: params.utmSource,
    utmMedium: params.utmMedium,
    utmCampaign: params.utmCampaign,
    utmContent: params.utmContent,
    referrerHost: params.referrerHost,
  });
  const click = sanitizeClickIdPair({
    clickId: params.clickId,
    clickIdKind: params.clickIdKind,
    fbclid: params.fbclid,
    gclid: params.gclid,
    ttclid: params.ttclid,
  });
  const sourceRefId = sanitizeSourceRefId(params.sourceRefId);
  const touchedAt = params.touchedAt ?? ctx.now;
  const clickTouchedAt = click.clickId && click.clickIdKind ? touchedAt : null;
  const sourceKind = isAttributionSourceKind(params.sourceKind) ? params.sourceKind : 'direct';

  await sql`
    INSERT INTO ludy_crm.attribution_touch (
      org_id, party_id, deal_id, touch_role, source_kind, source_ref_id,
      utm_source, utm_medium, utm_campaign, utm_content, referrer_host,
      click_id, click_id_kind, click_touched_at,
      touched_at, created_at, updated_at
    )
    VALUES (
      ${ctx.orgId}::uuid, ${params.partyId}::uuid, NULL, 'first', ${sourceKind}, ${sourceRefId},
      ${utm.utmSource}, ${utm.utmMedium}, ${utm.utmCampaign}, ${utm.utmContent}, ${utm.referrerHost},
      ${click.clickId}, ${click.clickIdKind}, ${clickTouchedAt},
      ${touchedAt}, ${ctx.now}, ${ctx.now}
    )
    ON CONFLICT (org_id, party_id, touch_role) WHERE deal_id IS NULL
    DO NOTHING
  `.execute(ctx.trx);

  await sql`
    INSERT INTO ludy_crm.attribution_touch (
      org_id, party_id, deal_id, touch_role, source_kind, source_ref_id,
      utm_source, utm_medium, utm_campaign, utm_content, referrer_host,
      click_id, click_id_kind, click_touched_at,
      touched_at, created_at, updated_at
    )
    VALUES (
      ${ctx.orgId}::uuid, ${params.partyId}::uuid, NULL, 'last', ${sourceKind}, ${sourceRefId},
      ${utm.utmSource}, ${utm.utmMedium}, ${utm.utmCampaign}, ${utm.utmContent}, ${utm.referrerHost},
      ${click.clickId}, ${click.clickIdKind}, ${clickTouchedAt},
      ${touchedAt}, ${ctx.now}, ${ctx.now}
    )
    ON CONFLICT (org_id, party_id, touch_role) WHERE deal_id IS NULL
    DO UPDATE SET
      source_kind = EXCLUDED.source_kind,
      source_ref_id = EXCLUDED.source_ref_id,
      utm_source = EXCLUDED.utm_source,
      utm_medium = EXCLUDED.utm_medium,
      utm_campaign = EXCLUDED.utm_campaign,
      utm_content = EXCLUDED.utm_content,
      referrer_host = EXCLUDED.referrer_host,
      click_id = COALESCE(EXCLUDED.click_id, ludy_crm.attribution_touch.click_id),
      click_id_kind = CASE
        WHEN EXCLUDED.click_id IS NOT NULL THEN EXCLUDED.click_id_kind
        ELSE ludy_crm.attribution_touch.click_id_kind
      END,
      click_touched_at = CASE
        WHEN EXCLUDED.click_id IS NOT NULL THEN EXCLUDED.click_touched_at
        ELSE ludy_crm.attribution_touch.click_touched_at
      END,
      touched_at = EXCLUDED.touched_at,
      updated_at = EXCLUDED.updated_at
    WHERE ludy_crm.attribution_touch.touched_at <= EXCLUDED.touched_at
  `.execute(ctx.trx);

  return { recorded: true };
}

export interface SnapshotDealAttributionParams {
  dealId: string;
  partyId: string;
  fallback?: {
    sourceKind: AttributionSourceKind;
    sourceRefId?: string | null | undefined;
    utm?: PublicUtmFields | null | undefined;
    touchedAt?: Date | undefined;
  } | null;
}

/**
 * Snapshots a contact's current `first` and `last` touches onto a newly created deal (`deal_id IS NOT NULL`).
 * If the contact has no touches yet, derives one automatically from `fallback`, from the contact's latest
 * conversation (if any), or falls back to `direct` so zero-setup attribution always works.
 */
export async function snapshotDealAttribution(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  params: SnapshotDealAttributionParams,
): Promise<void> {
  if (params.fallback) {
    // Always record explicit incoming touch (e.g. Meta Lead Ads) before snapshotting:
    // first-touch remains immutable via ON CONFLICT DO NOTHING while last-touch advances for returning leads.
    await recordPartyAttributionTouch(ctx, {
      partyId: params.partyId,
      sourceKind: params.fallback.sourceKind,
      sourceRefId: params.fallback.sourceRefId ?? null,
      utmSource: params.fallback.utm?.utmSource ?? null,
      utmMedium: params.fallback.utm?.utmMedium ?? null,
      utmCampaign: params.fallback.utm?.utmCampaign ?? null,
      utmContent: params.fallback.utm?.utmContent ?? null,
      referrerHost: params.fallback.utm?.referrerHost ?? null,
      clickId: params.fallback.utm?.clickId ?? null,
      clickIdKind: params.fallback.utm?.clickIdKind ?? null,
      touchedAt: params.fallback.touchedAt ?? ctx.now,
    });
  }

  let touches = await ctx.trx
    .selectFrom('ludy_crm.attribution_touch')
    .select([
      'touch_role',
      'source_kind',
      'source_ref_id',
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'utm_content',
      'referrer_host',
      'click_id',
      'click_id_kind',
      'click_touched_at',
      'touched_at',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('party_id', '=', params.partyId)
    .where('deal_id', 'is', null)
    .execute();

  if (touches.length === 0) {
    // Auto-discover from the contact's latest linked conversation (if any) without manual setup.
    const { rows: convRows } = await sql<{
      provider: string | null;
      sender_unverified: boolean;
      referral_ad_id: string | null;
      lead_form_id: string | null;
      campaign_id: string | null;
      attribution: unknown;
      opened_at: Date;
      last_inbound_at: Date | null;
    }>`
      SELECT
        ch.provider,
        c.sender_unverified,
        c.referral_ad_id,
        c.lead_form_id,
        c.campaign_id,
        c.attribution,
        c.opened_at,
        c.last_inbound_at
      FROM ludy_kernel.conversation c
      LEFT JOIN ludy_kernel.channel_connection ch
        ON ch.org_id = c.org_id
       AND ch.id = c.channel_connection_id
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.party_id = ${params.partyId}::uuid
      ORDER BY c.opened_at DESC, c.id DESC
      LIMIT 1
    `.execute(ctx.trx);

    const conv = convRows[0];
    if (conv) {
      const pair = parseStoredAttributionPair(conv.attribution);
      const allowClickId = !conv.sender_unverified;
      const derivedKind = deriveSourceKindFromConversation({
        provider: conv.provider,
        referralAdId: conv.referral_ad_id,
        leadFormId: conv.lead_form_id,
        campaignId: conv.campaign_id,
      });
      const sourceRef = conv.referral_ad_id ?? conv.lead_form_id ?? conv.campaign_id ?? null;
      const firstAt = conv.opened_at ?? ctx.now;
      await recordPartyAttributionTouch(ctx, {
        partyId: params.partyId,
        sourceKind: derivedKind,
        sourceRefId: sourceRef,
        utmSource: pair.first.utmSource,
        utmMedium: pair.first.utmMedium,
        utmCampaign: pair.first.utmCampaign,
        utmContent: pair.first.utmContent,
        referrerHost: pair.first.referrerHost,
        clickId: allowClickId ? (pair.first.clickId ?? null) : null,
        clickIdKind: allowClickId ? (pair.first.clickIdKind ?? null) : null,
        touchedAt: firstAt,
      });
      if (pair.last) {
        const lastAt =
          conv.last_inbound_at && conv.last_inbound_at.getTime() >= firstAt.getTime()
            ? conv.last_inbound_at
            : ctx.now;
        await recordPartyAttributionTouch(ctx, {
          partyId: params.partyId,
          sourceKind: derivedKind,
          sourceRefId: sourceRef,
          utmSource: pair.last.utmSource,
          utmMedium: pair.last.utmMedium,
          utmCampaign: pair.last.utmCampaign,
          utmContent: pair.last.utmContent,
          referrerHost: pair.last.referrerHost,
          clickId: allowClickId ? (pair.last.clickId ?? null) : null,
          clickIdKind: allowClickId ? (pair.last.clickIdKind ?? null) : null,
          touchedAt: lastAt,
        });
      }
    } else {
      await recordPartyAttributionTouch(ctx, {
        partyId: params.partyId,
        sourceKind: 'direct',
        touchedAt: ctx.now,
      });
    }

    touches = await ctx.trx
      .selectFrom('ludy_crm.attribution_touch')
      .select([
        'touch_role',
        'source_kind',
        'source_ref_id',
        'utm_source',
        'utm_medium',
        'utm_campaign',
        'utm_content',
        'referrer_host',
        'click_id',
        'click_id_kind',
        'click_touched_at',
        'touched_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('party_id', '=', params.partyId)
      .where('deal_id', 'is', null)
      .execute();
  }

  for (const touch of touches) {
    await sql`
      INSERT INTO ludy_crm.attribution_touch (
        org_id, party_id, deal_id, touch_role, source_kind, source_ref_id,
        utm_source, utm_medium, utm_campaign, utm_content, referrer_host,
        click_id, click_id_kind, click_touched_at,
        touched_at, created_at, updated_at
      )
      VALUES (
        ${ctx.orgId}::uuid, ${params.partyId}::uuid, ${params.dealId}::uuid,
        ${touch.touch_role}, ${touch.source_kind}, ${touch.source_ref_id},
        ${touch.utm_source}, ${touch.utm_medium}, ${touch.utm_campaign},
        ${touch.utm_content}, ${touch.referrer_host},
        ${touch.click_id}, ${touch.click_id_kind}, ${touch.click_touched_at},
        ${touch.touched_at}, ${ctx.now}, ${ctx.now}
      )
      ON CONFLICT (org_id, deal_id, touch_role) WHERE deal_id IS NOT NULL
      DO NOTHING
    `.execute(ctx.trx);
  }
}

export const crmAttributionRecord = defineCommand({
  name: 'crm.attribution.record',
  input: zAttributionRecordInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.party', id: input.partyId }),
  handler: async (ctx, input): Promise<{ recorded: boolean }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới chạy được việc này');
    }
    const party = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.partyId)
      .where('erased_at', 'is', null)
      .executeTakeFirst();
    if (!party) {
      return { recorded: false };
    }
    const touchedAt = input.touchedAt ? new Date(input.touchedAt) : ctx.now;
    const validTouchedAt = Number.isNaN(touchedAt.getTime()) ? ctx.now : touchedAt;
    const utm = sanitizePublicUtmPayload(input);
    const result = await recordPartyAttributionTouch(ctx, {
      partyId: input.partyId,
      sourceKind: input.sourceKind,
      sourceRefId: input.sourceRefId ?? null,
      utmSource: utm.utmSource,
      utmMedium: utm.utmMedium,
      utmCampaign: utm.utmCampaign,
      utmContent: utm.utmContent,
      referrerHost: utm.referrerHost,
      clickId: input.clickId,
      clickIdKind: input.clickIdKind,
      fbclid: input.fbclid,
      gclid: input.gclid,
      ttclid: input.ttclid,
      touchedAt: validTouchedAt,
    });
    ctx.audit({
      partyId: input.partyId,
      sourceKind: input.sourceKind,
      hasUtm: hasAnyPublicUtm(utm),
    });
    return result;
  },
});

export const crmAttributionRecordFromConversation = defineCommand({
  name: 'crm.attribution.record_from_conversation',
  input: zAttributionRecordFromConversationInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'kernel.party', id: input.partyId }),
  handler: async (ctx, input): Promise<{ recorded: boolean }> => {
    const { rows } = await sql<{
      provider: string | null;
      referral_ad_id: string | null;
      lead_form_id: string | null;
      campaign_id: string | null;
      attribution: unknown;
      opened_at: Date;
      last_inbound_at: Date | null;
    }>`
      SELECT
        ch.provider,
        c.referral_ad_id,
        c.lead_form_id,
        c.campaign_id,
        c.attribution,
        c.opened_at,
        c.last_inbound_at
      FROM ludy_kernel.conversation c
      LEFT JOIN ludy_kernel.channel_connection ch
        ON ch.org_id = c.org_id
       AND ch.id = c.channel_connection_id
      JOIN ludy_kernel.party p
        ON p.org_id = c.org_id
       AND p.id = c.party_id
       AND p.erased_at IS NULL
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.id = ${input.conversationId}::uuid
        AND c.party_id = ${input.partyId}::uuid
      LIMIT 1
    `.execute(ctx.trx);

    const conv = rows[0];
    if (!conv) {
      return { recorded: false };
    }
    const pair = parseStoredAttributionPair(conv.attribution);
    const sourceKind = deriveSourceKindFromConversation({
      provider: conv.provider,
      referralAdId: conv.referral_ad_id,
      leadFormId: conv.lead_form_id,
      campaignId: conv.campaign_id,
    });
    const sourceRef = conv.referral_ad_id ?? conv.lead_form_id ?? conv.campaign_id ?? null;
    const firstAt = conv.opened_at ?? ctx.now;
    const result = await recordPartyAttributionTouch(ctx, {
      partyId: input.partyId,
      sourceKind,
      sourceRefId: sourceRef,
      utmSource: pair.first.utmSource,
      utmMedium: pair.first.utmMedium,
      utmCampaign: pair.first.utmCampaign,
      utmContent: pair.first.utmContent,
      referrerHost: pair.first.referrerHost,
      clickId: pair.first.clickId ?? null,
      clickIdKind: pair.first.clickIdKind ?? null,
      touchedAt: firstAt,
    });
    if (pair.last) {
      const lastAt =
        conv.last_inbound_at && conv.last_inbound_at.getTime() >= firstAt.getTime()
          ? conv.last_inbound_at
          : ctx.now;
      await recordPartyAttributionTouch(ctx, {
        partyId: input.partyId,
        sourceKind,
        sourceRefId: sourceRef,
        utmSource: pair.last.utmSource,
        utmMedium: pair.last.utmMedium,
        utmCampaign: pair.last.utmCampaign,
        utmContent: pair.last.utmContent,
        referrerHost: pair.last.referrerHost,
        clickId: pair.last.clickId ?? null,
        clickIdKind: pair.last.clickIdKind ?? null,
        touchedAt: lastAt,
      });
    }
    ctx.audit({
      partyId: input.partyId,
      conversationId: input.conversationId,
      sourceKind,
      hasUtm: hasAnyPublicUtm(pair.first) || (pair.last !== null && hasAnyPublicUtm(pair.last)),
    });
    return result;
  },
});

interface GroupKeyFields {
  sourceKind: AttributionSourceKind;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
}

function makeGroupKey(fields: GroupKeyFields): string {
  return [
    fields.sourceKind,
    fields.utmSource ?? '',
    fields.utmMedium ?? '',
    fields.utmCampaign ?? '',
  ].join('\u0000');
}

interface FunnelGroupRevenueEntry {
  currency: string;
  revenue: string;
  wonDeals: number;
}

interface FunnelGroupRow {
  source_kind: string;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  meta_ref_id: string | null;
  leads: number;
  deals: number;
  won_deals: number;
  revenue_entries: FunnelGroupRevenueEntry[] | string | null;
}

interface TotalRevenueRow {
  currency: string;
  revenue: string;
  won_deals: number;
}

interface AdsSpendLookupResult {
  hasConnectedAds: boolean;
  accountSpend: Array<{ provider: string; currency: string; spend: string }>;
  campaignSpend: Array<{
    provider: string;
    externalObjectId: string;
    objectName: string;
    currency: string;
    spend: string;
  }>;
  adToCampaign?: Array<{ provider?: string; externalAdId: string; campaignExternalId: string; campaignName: string }>;
}

const META_AD_PROVIDERS = new Set(['meta_ads', 'sandbox_ads']);

function isMetaAdProvider(provider: string | undefined): boolean {
  return provider !== undefined && META_AD_PROVIDERS.has(provider.trim().toLowerCase());
}

function preferredProviderForUtmSource(utmSource: string | null): string | null {
  const src = (utmSource ?? '').trim().toLowerCase();
  if (!src) return null;
  if (
    src === 'facebook' ||
    src === 'fb' ||
    src === 'instagram' ||
    src === 'ig' ||
    src === 'meta' ||
    src === 'meta_ads' ||
    src === 'facebook_ads' ||
    src === 'fb_ads'
  ) {
    return 'meta_ads';
  }
  if (src === 'google' || src === 'google_ads' || src === 'adwords') return 'google_ads';
  if (src === 'tiktok' || src === 'tiktok_ads') return 'tiktok_ads';
  if (src === 'linkedin' || src === 'linkedin_ads') return 'linkedin_ads';
  if (src === 'twitter' || src === 'x' || src === 'x_ads') return 'x_ads';
  return null;
}

const PAID_UTM_MEDIUMS = new Set([
  'cpc',
  'ppc',
  'paid',
  'paid_social',
  'paidsocial',
  'paid_search',
  'paidsearch',
  'cpm',
  'display',
  'ads',
  'ad',
  'retargeting',
]);

const EXPLICIT_PAID_UTM_SOURCES = new Set(['meta_ads', 'facebook_ads', 'fb_ads', 'google_ads', 'tiktok_ads']);

function isPaidEligibleBucket(bucket: {
  sourceKind: AttributionSourceKind;
  utmSource: string | null;
  utmMedium: string | null;
}): boolean {
  if (bucket.sourceKind === 'meta_ads') return true;
  if (bucket.sourceKind === 'email_campaign') return false;
  const med = (bucket.utmMedium ?? '').trim().toLowerCase();
  if (med && PAID_UTM_MEDIUMS.has(med)) return true;
  const src = (bucket.utmSource ?? '').trim().toLowerCase();
  return Boolean(src && EXPLICIT_PAID_UTM_SOURCES.has(src));
}

function parseRevenueEntries(raw: FunnelGroupRow['revenue_entries']): FunnelGroupRevenueEntry[] {
  if (!raw) return [];
  const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return Array.isArray(parsed) ? (parsed as FunnelGroupRevenueEntry[]) : [];
}

interface PaidCampaignFilter {
  lowerCampaignKeys: readonly string[];
  lowerMetaAdIds: readonly string[];
}

function queryFunnelGroups(
  trx: QueryContext['trx'],
  orgId: string,
  model: AttributionModel,
  fromDate: Date,
  toDate: Date,
  sourceKindFilter: AttributionSourceKind | null,
  limit: number,
  paidCampaignFilter: PaidCampaignFilter | null = null,
) {
  const filterByPaidCampaigns = paidCampaignFilter !== null;
  const lowerCampaignKeys = paidCampaignFilter ? [...paidCampaignFilter.lowerCampaignKeys] : [];
  const lowerMetaAdIds = paidCampaignFilter ? [...paidCampaignFilter.lowerMetaAdIds] : [];
  return sql<FunnelGroupRow>`
    WITH canonical_touches AS (
      SELECT DISTINCT ON (coalesce(p.duplicate_of, p.id))
        coalesce(p.duplicate_of, p.id) AS canonical_party_id,
        t.source_kind,
        t.utm_source,
        t.utm_medium,
        t.utm_campaign,
        CASE WHEN t.source_kind = 'meta_ads' AND t.utm_campaign IS NULL THEN t.source_ref_id ELSE NULL END AS meta_ref_id
      FROM ludy_crm.attribution_touch t
      JOIN ludy_kernel.party p
        ON p.org_id = t.org_id
       AND p.id = t.party_id
      WHERE t.org_id = ${orgId}::uuid
        AND t.deal_id IS NULL
        AND t.touch_role = ${model}
        AND t.touched_at >= ${fromDate}
        AND t.touched_at <= ${toDate}
      ORDER BY
        coalesce(p.duplicate_of, p.id),
        CASE WHEN ${model} = 'first' THEN t.touched_at END ASC,
        CASE WHEN ${model} = 'last' THEN t.touched_at END DESC,
        t.id ASC
    ),
    lead_agg AS (
      SELECT
        ct.source_kind,
        ct.utm_source,
        ct.utm_medium,
        ct.utm_campaign,
        ct.meta_ref_id,
        pg_catalog.count(*)::int AS leads
      FROM canonical_touches ct
      WHERE (${sourceKindFilter}::text IS NULL OR ct.source_kind = ${sourceKindFilter}::text)
        AND (
          NOT ${filterByPaidCampaigns}::boolean
          OR (ct.utm_campaign IS NOT NULL AND pg_catalog.lower(pg_catalog.btrim(ct.utm_campaign)) = ANY(${lowerCampaignKeys}::text[]))
          OR (ct.meta_ref_id IS NOT NULL AND pg_catalog.lower(pg_catalog.btrim(ct.meta_ref_id)) = ANY(${lowerMetaAdIds}::text[]))
        )
      GROUP BY ct.source_kind, ct.utm_source, ct.utm_medium, ct.utm_campaign, ct.meta_ref_id
    ),
    deal_agg AS (
      SELECT
        coalesce(t.source_kind, 'direct') AS source_kind,
        t.utm_source,
        t.utm_medium,
        t.utm_campaign,
        CASE WHEN coalesce(t.source_kind, 'direct') = 'meta_ads' AND t.utm_campaign IS NULL THEN t.source_ref_id ELSE NULL END AS meta_ref_id,
        pg_catalog.count(DISTINCT d.id)::int AS deals,
        pg_catalog.count(DISTINCT CASE WHEN s.kind = 'won' THEN d.id END)::int AS won_deals
      FROM ludy_crm.deal d
      JOIN ludy_crm.pipeline_stage s
        ON s.org_id = d.org_id
       AND s.id = d.stage_id
      LEFT JOIN ludy_crm.attribution_touch t
        ON t.org_id = d.org_id
       AND t.deal_id = d.id
       AND t.touch_role = ${model}
      WHERE d.org_id = ${orgId}::uuid
        AND d.created_at >= ${fromDate}
        AND d.created_at <= ${toDate}
        AND (${sourceKindFilter}::text IS NULL OR coalesce(t.source_kind, 'direct') = ${sourceKindFilter}::text)
        AND (
          NOT ${filterByPaidCampaigns}::boolean
          OR (t.utm_campaign IS NOT NULL AND pg_catalog.lower(pg_catalog.btrim(t.utm_campaign)) = ANY(${lowerCampaignKeys}::text[]))
          OR (coalesce(t.source_kind, 'direct') = 'meta_ads' AND t.utm_campaign IS NULL AND t.source_ref_id IS NOT NULL AND pg_catalog.lower(pg_catalog.btrim(t.source_ref_id)) = ANY(${lowerMetaAdIds}::text[]))
        )
      GROUP BY
        coalesce(t.source_kind, 'direct'),
        t.utm_source,
        t.utm_medium,
        t.utm_campaign,
        CASE WHEN coalesce(t.source_kind, 'direct') = 'meta_ads' AND t.utm_campaign IS NULL THEN t.source_ref_id ELSE NULL END
    ),
    rev_per_curr AS (
      SELECT
        coalesce(t.source_kind, 'direct') AS source_kind,
        t.utm_source,
        t.utm_medium,
        t.utm_campaign,
        CASE WHEN coalesce(t.source_kind, 'direct') = 'meta_ads' AND t.utm_campaign IS NULL THEN t.source_ref_id ELSE NULL END AS meta_ref_id,
        so.currency,
        coalesce(pg_catalog.sum(so.total), 0)::text AS revenue,
        pg_catalog.count(DISTINCT so.deal_id)::int AS won_deals
      FROM ludy_crm.sales_order so
      LEFT JOIN ludy_crm.attribution_touch t
        ON t.org_id = so.org_id
       AND t.deal_id = so.deal_id
       AND t.touch_role = ${model}
      WHERE so.org_id = ${orgId}::uuid
        AND so.status = 'confirmed'
        AND so.total > 0
        AND so.deal_id IS NOT NULL
        AND coalesce(so.confirmed_at, so.created_at) >= ${fromDate}
        AND coalesce(so.confirmed_at, so.created_at) <= ${toDate}
        AND (${sourceKindFilter}::text IS NULL OR coalesce(t.source_kind, 'direct') = ${sourceKindFilter}::text)
        AND (
          NOT ${filterByPaidCampaigns}::boolean
          OR (t.utm_campaign IS NOT NULL AND pg_catalog.lower(pg_catalog.btrim(t.utm_campaign)) = ANY(${lowerCampaignKeys}::text[]))
          OR (coalesce(t.source_kind, 'direct') = 'meta_ads' AND t.utm_campaign IS NULL AND t.source_ref_id IS NOT NULL AND pg_catalog.lower(pg_catalog.btrim(t.source_ref_id)) = ANY(${lowerMetaAdIds}::text[]))
        )
      GROUP BY
        coalesce(t.source_kind, 'direct'),
        t.utm_source,
        t.utm_medium,
        t.utm_campaign,
        CASE WHEN coalesce(t.source_kind, 'direct') = 'meta_ads' AND t.utm_campaign IS NULL THEN t.source_ref_id ELSE NULL END,
        so.currency
    ),
    rev_agg AS (
      SELECT
        r.source_kind,
        r.utm_source,
        r.utm_medium,
        r.utm_campaign,
        r.meta_ref_id,
        true AS has_revenue,
        pg_catalog.sum(r.won_deals)::int AS rev_won_deals,
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'currency', r.currency,
            'revenue', r.revenue,
            'wonDeals', r.won_deals
          )
          ORDER BY r.currency
        ) AS revenue_entries
      FROM rev_per_curr r
      GROUP BY r.source_kind, r.utm_source, r.utm_medium, r.utm_campaign, r.meta_ref_id
    ),
    all_keys AS (
      SELECT source_kind, utm_source, utm_medium, utm_campaign, meta_ref_id FROM lead_agg
      UNION
      SELECT source_kind, utm_source, utm_medium, utm_campaign, meta_ref_id FROM deal_agg
      UNION
      SELECT source_kind, utm_source, utm_medium, utm_campaign, meta_ref_id FROM rev_agg
    )
    SELECT
      k.source_kind,
      k.utm_source,
      k.utm_medium,
      k.utm_campaign,
      k.meta_ref_id,
      coalesce(l.leads, 0)::int AS leads,
      coalesce(d.deals, 0)::int AS deals,
      coalesce(d.won_deals, 0)::int AS won_deals,
      coalesce(r.revenue_entries, '[]'::jsonb) AS revenue_entries
    FROM all_keys k
    LEFT JOIN lead_agg l
      ON l.source_kind = k.source_kind
     AND l.utm_source IS NOT DISTINCT FROM k.utm_source
     AND l.utm_medium IS NOT DISTINCT FROM k.utm_medium
     AND l.utm_campaign IS NOT DISTINCT FROM k.utm_campaign
     AND l.meta_ref_id IS NOT DISTINCT FROM k.meta_ref_id
    LEFT JOIN deal_agg d
      ON d.source_kind = k.source_kind
     AND d.utm_source IS NOT DISTINCT FROM k.utm_source
     AND d.utm_medium IS NOT DISTINCT FROM k.utm_medium
     AND d.utm_campaign IS NOT DISTINCT FROM k.utm_campaign
     AND d.meta_ref_id IS NOT DISTINCT FROM k.meta_ref_id
    LEFT JOIN rev_agg r
      ON r.source_kind = k.source_kind
     AND r.utm_source IS NOT DISTINCT FROM k.utm_source
     AND r.utm_medium IS NOT DISTINCT FROM k.utm_medium
     AND r.utm_campaign IS NOT DISTINCT FROM k.utm_campaign
     AND r.meta_ref_id IS NOT DISTINCT FROM k.meta_ref_id
    ORDER BY
      coalesce(r.has_revenue, false) DESC,
      coalesce(d.won_deals, 0) DESC,
      coalesce(r.rev_won_deals, 0) DESC,
      coalesce(d.deals, 0) DESC,
      coalesce(l.leads, 0) DESC,
      k.source_kind ASC,
      k.utm_source ASC NULLS FIRST,
      k.utm_campaign ASC NULLS FIRST
    LIMIT ${limit}
  `.execute(trx);
}

function addCurrencyMap(
  map: Map<string, { revenue: DecimalValue; wonDeals: number }>,
  currency: string,
  revenueRaw: string,
  wonDeals: number,
): void {
  const prev = map.get(currency);
  const rev = money(revenueRaw);
  if (prev) {
    prev.revenue = prev.revenue.plus(rev);
    prev.wonDeals += wonDeals;
  } else {
    map.set(currency, { revenue: rev, wonDeals });
  }
}

function sortRevenueByCurrency(
  map: Map<string, { revenue: DecimalValue; wonDeals: number }>,
): AttributionCurrencyRevenue[] {
  return [...map.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([currency, entry]) => ({
      currency,
      revenue: formatDecimalFixed(entry.revenue),
      wonDeals: entry.wonDeals,
    }));
}

function sortSpendByCurrency(map: Map<string, DecimalValue>): AttributionCurrencySpend[] {
  return [...map.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([currency, amount]) => ({
      currency,
      spend: formatDecimalFixed(amount),
    }));
}

function allocateSpendProportional(
  totalSpend: DecimalValue,
  weights: readonly DecimalValue[],
): DecimalValue[] {
  if (weights.length === 0) return [];
  if (weights.length === 1) return [totalSpend];
  const zero = money('0');
  let weightSum = zero;
  let lastPositiveIdx = -1;
  for (let i = 0; i < weights.length; i++) {
    const w = weights[i]!;
    if (w.gt(0)) {
      weightSum = weightSum.plus(w);
      lastPositiveIdx = i;
    }
  }
  if (weightSum.lte(0) || lastPositiveIdx < 0) {
    const equalCount = new Decimal(weights.length);
    const out: DecimalValue[] = [];
    let allocated = zero;
    for (let i = 0; i < weights.length; i++) {
      if (i === weights.length - 1) {
        out.push(totalSpend.minus(allocated));
      } else {
        const share = totalSpend.div(equalCount).toDecimalPlaces(2);
        out.push(share);
        allocated = allocated.plus(share);
      }
    }
    return out;
  }
  const out: DecimalValue[] = [];
  let allocated = zero;
  for (let i = 0; i < weights.length; i++) {
    const w = weights[i]!;
    if (w.lte(0)) {
      out.push(zero);
    } else if (i === lastPositiveIdx) {
      out.push(totalSpend.minus(allocated));
    } else {
      const share = totalSpend.times(w).div(weightSum).toDecimalPlaces(2);
      out.push(share);
      allocated = allocated.plus(share);
    }
  }
  return out;
}

export async function loadAttributionReport(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'installed' | 'query'>,
  input: { days: AttributionDays; model: AttributionModel; sourceKind?: AttributionSourceKind | undefined },
  now: Date = new Date(),
): Promise<AttributionReport> {
  const toDay = vietnamToday(now);
  const fromDay = shiftIsoDay(toDay, -(input.days - 1));
  const fromDate = new Date(`${fromDay}T00:00:00+07:00`);
  const toDate = new Date(`${toDay}T23:59:59.999+07:00`);
  const fromIso = fromDate.toISOString();
  const toIso = toDate.toISOString();
  const sourceKindFilter = input.sourceKind ?? null;
  const sqlGroupLimit = ATTRIBUTION_REPORT_MAX_ROWS + 50;

  const [groupsRes, totalLeadsRes, totalDealsRes, totalRevenueRes] = await Promise.all([
    queryFunnelGroups(ctx.trx, ctx.orgId, input.model, fromDate, toDate, sourceKindFilter, sqlGroupLimit),
    sql<{ leads: number }>`
      WITH canonical_touches AS (
        SELECT DISTINCT ON (coalesce(p.duplicate_of, p.id))
          t.source_kind
        FROM ludy_crm.attribution_touch t
        JOIN ludy_kernel.party p
          ON p.org_id = t.org_id
         AND p.id = t.party_id
        WHERE t.org_id = ${ctx.orgId}::uuid
          AND t.deal_id IS NULL
          AND t.touch_role = ${input.model}
          AND t.touched_at >= ${fromDate}
          AND t.touched_at <= ${toDate}
        ORDER BY
          coalesce(p.duplicate_of, p.id),
          CASE WHEN ${input.model} = 'first' THEN t.touched_at END ASC,
          CASE WHEN ${input.model} = 'last' THEN t.touched_at END DESC,
          t.id ASC
      )
      SELECT pg_catalog.count(*)::int AS leads
      FROM canonical_touches ct
      WHERE (${sourceKindFilter}::text IS NULL OR ct.source_kind = ${sourceKindFilter}::text)
    `.execute(ctx.trx),
    sql<{ deals: number; won_deals: number }>`
      SELECT
        pg_catalog.count(DISTINCT d.id)::int AS deals,
        pg_catalog.count(DISTINCT CASE WHEN s.kind = 'won' THEN d.id END)::int AS won_deals
      FROM ludy_crm.deal d
      JOIN ludy_crm.pipeline_stage s
        ON s.org_id = d.org_id
       AND s.id = d.stage_id
      LEFT JOIN ludy_crm.attribution_touch t
        ON t.org_id = d.org_id
       AND t.deal_id = d.id
       AND t.touch_role = ${input.model}
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND d.created_at >= ${fromDate}
        AND d.created_at <= ${toDate}
        AND (${sourceKindFilter}::text IS NULL OR coalesce(t.source_kind, 'direct') = ${sourceKindFilter}::text)
    `.execute(ctx.trx),
    sql<TotalRevenueRow>`
      SELECT
        so.currency,
        coalesce(pg_catalog.sum(so.total), 0)::text AS revenue,
        pg_catalog.count(DISTINCT so.deal_id)::int AS won_deals
      FROM ludy_crm.sales_order so
      LEFT JOIN ludy_crm.attribution_touch t
        ON t.org_id = so.org_id
       AND t.deal_id = so.deal_id
       AND t.touch_role = ${input.model}
      WHERE so.org_id = ${ctx.orgId}::uuid
        AND so.status = 'confirmed'
        AND so.total > 0
        AND so.deal_id IS NOT NULL
        AND coalesce(so.confirmed_at, so.created_at) >= ${fromDate}
        AND coalesce(so.confirmed_at, so.created_at) <= ${toDate}
        AND (${sourceKindFilter}::text IS NULL OR coalesce(t.source_kind, 'direct') = ${sourceKindFilter}::text)
      GROUP BY so.currency
    `.execute(ctx.trx),
  ]);

  let hasConnectedAds = false;
  const totalAdSpendMap = new Map<string, DecimalValue>();
  const metaAccountAdSpendMap = new Map<string, DecimalValue>();
  interface CampaignSpendEntry {
    canonicalKey: string;
    provider: string;
    byCurrency: Map<string, DecimalValue>;
  }
  const campaignSpendByCanonical = new Map<string, CampaignSpendEntry>();
  const campaignSpendById = new Map<string, Map<string, CampaignSpendEntry>>();
  const campaignSpendByName = new Map<string, Map<string, CampaignSpendEntry>>();
  const adIdToCampaign = new Map<string, { lookupKey: string; displayCampaign: string }>();

  // Optional cross-module spend & ROAS read strictly via ctx.query (ADR-0031, zero cross-schema SQL).
  if (ctx.installed('ads')) {
    try {
      const adsRes = await ctx.query<AdsSpendLookupResult>('ads.attribution.spend', { fromDay, toDay });
      if (adsRes.status === 'ok' && adsRes.value.hasConnectedAds) {
        hasConnectedAds = true;
        for (const row of adsRes.value.accountSpend) {
          const spendAmt = money(row.spend);
          totalAdSpendMap.set(row.currency, (totalAdSpendMap.get(row.currency) ?? money('0')).plus(spendAmt));
          if (isMetaAdProvider(row.provider)) {
            metaAccountAdSpendMap.set(
              row.currency,
              (metaAccountAdSpendMap.get(row.currency) ?? money('0')).plus(spendAmt),
            );
          }
        }
        for (const row of adsRes.value.campaignSpend) {
          const spendVal = money(row.spend);
          const providerKey = row.provider.trim().toLowerCase();
          const idKey = row.externalObjectId.trim().toLowerCase();
          const nameKey = row.objectName.trim().toLowerCase();
          const objectKey = idKey || nameKey;
          if (!objectKey) continue;
          const canonicalKey = `${providerKey}:${objectKey}`;
          let entry = campaignSpendByCanonical.get(canonicalKey);
          if (!entry) {
            entry = { canonicalKey, provider: providerKey, byCurrency: new Map() };
            campaignSpendByCanonical.set(canonicalKey, entry);
          }
          entry.byCurrency.set(row.currency, (entry.byCurrency.get(row.currency) ?? money('0')).plus(spendVal));
          if (idKey) {
            let byId = campaignSpendById.get(idKey);
            if (!byId) {
              byId = new Map();
              campaignSpendById.set(idKey, byId);
            }
            byId.set(canonicalKey, entry);
          }
          if (nameKey) {
            let byCanonical = campaignSpendByName.get(nameKey);
            if (!byCanonical) {
              byCanonical = new Map();
              campaignSpendByName.set(nameKey, byCanonical);
            }
            byCanonical.set(canonicalKey, entry);
          }
        }
        for (const link of adsRes.value.adToCampaign ?? []) {
          if (link.provider && !isMetaAdProvider(link.provider)) continue;
          const adKey = link.externalAdId.trim().toLowerCase();
          const campKey = link.campaignExternalId.trim().toLowerCase() || link.campaignName.trim().toLowerCase();
          const displayCampaign = link.campaignName.trim() || link.campaignExternalId.trim();
          if (adKey && campKey && displayCampaign && !adIdToCampaign.has(adKey)) {
            adIdToCampaign.set(adKey, { lookupKey: campKey, displayCampaign });
          }
        }
      }
    } catch (error) {
      if (!(error instanceof DomainError && (error.code === 'MODULE_DISABLED' || error.code === 'APP_DISABLED'))) {
        throw error;
      }
    }
  }

  interface MutableBucket {
    key: string;
    displayKey: string;
    sourceKind: AttributionSourceKind;
    utmSource: string | null;
    utmMedium: string | null;
    utmCampaign: string | null;
    campaignLookupKey: string | null;
    leads: number;
    deals: number;
    wonDeals: number;
    revenueMap: Map<string, { revenue: DecimalValue; wonDeals: number }>;
  }

  const buildBucketsFromRows = (rawRows: readonly FunnelGroupRow[]): Map<string, MutableBucket> => {
    const map = new Map<string, MutableBucket>();
    for (const raw of rawRows) {
      const sourceKind: AttributionSourceKind = isAttributionSourceKind(raw.source_kind)
        ? raw.source_kind
        : 'direct';
      let resolvedCampaign = raw.utm_campaign;
      let campaignLookupKey: string | null = raw.utm_campaign ? raw.utm_campaign.trim().toLowerCase() : null;
      if (sourceKind === 'meta_ads' && !resolvedCampaign && raw.meta_ref_id) {
        const mapped = adIdToCampaign.get(raw.meta_ref_id.trim().toLowerCase());
        if (mapped) {
          resolvedCampaign = mapped.displayCampaign;
          campaignLookupKey = mapped.lookupKey;
        }
      }
      const fields: GroupKeyFields = {
        sourceKind,
        utmSource: raw.utm_source,
        utmMedium: raw.utm_medium,
        utmCampaign: resolvedCampaign,
      };
      const displayKey = makeGroupKey(fields);
      // Keep distinct campaign external IDs separate during spend allocation even when two campaigns share a display name.
      const key = `${displayKey}\u0000${campaignLookupKey ?? ''}`;
      let bucket = map.get(key);
      if (!bucket) {
        bucket = {
          key,
          displayKey,
          ...fields,
          campaignLookupKey,
          leads: 0,
          deals: 0,
          wonDeals: 0,
          revenueMap: new Map(),
        };
        map.set(key, bucket);
      }
      bucket.leads += raw.leads;
      bucket.deals += raw.deals;
      bucket.wonDeals += raw.won_deals;
      for (const rev of parseRevenueEntries(raw.revenue_entries)) {
        addCurrencyMap(bucket.revenueMap, rev.currency, rev.revenue, rev.wonDeals);
      }
    }
    return map;
  };

  const buckets = buildBucketsFromRows(groupsRes.rows);

  const resolveCampaignEntry = (bucket: MutableBucket): CampaignSpendEntry | undefined => {
    const lookupKey = bucket.campaignLookupKey;
    if (!lookupKey) return undefined;
    const pickCandidate = (candidates: Map<string, CampaignSpendEntry> | undefined): CampaignSpendEntry | undefined => {
      if (!candidates || candidates.size === 0) return undefined;
      let list = [...candidates.values()];
      if (bucket.sourceKind === 'meta_ads') {
        list = list.filter((e) => isMetaAdProvider(e.provider));
      } else {
        const preferred = preferredProviderForUtmSource(bucket.utmSource);
        if (preferred === 'meta_ads') {
          list = list.filter((e) => isMetaAdProvider(e.provider));
        } else if (preferred !== null) {
          list = list.filter((e) => e.provider === preferred);
        }
      }
      return list.length === 1 ? list[0] : undefined;
    };
    return pickCandidate(campaignSpendById.get(lookupKey)) ?? pickCandidate(campaignSpendByName.get(lookupKey));
  };

  // Compute filter-invariant spend and ROAS across all paid-eligible buckets sharing a campaign before applying sourceKindFilter.
  // When the displayed funnel query is filtered or capped (e.g. high visitor UTM cardinality), query strictly the connected
  // campaign keys so organic/spam UTMs cannot evict paid campaign revenue or distort ROAS.
  const bucketAdAllocation = new Map<
    string,
    { spendByCurrency: Map<string, DecimalValue>; roasByCurrency: Map<string, string | null> }
  >();
  const metaSpendAllocatedToNonMetaSources = new Map<string, DecimalValue>();
  const sqlHitCap = groupsRes.rows.length >= sqlGroupLimit;

  if (hasConnectedAds && campaignSpendByCanonical.size > 0) {
    const PAID_ALLOCATION_SQL_LIMIT = 1000;
    let allocationBuckets = buckets;
    let allocationTruncated = false;

    if (sourceKindFilter !== null || sqlHitCap) {
      const lowerCampaignKeys = [...new Set([...campaignSpendById.keys(), ...campaignSpendByName.keys()])];
      const lowerMetaAdIds = [...adIdToCampaign.keys()];
      const allocRes = await queryFunnelGroups(
        ctx.trx,
        ctx.orgId,
        input.model,
        fromDate,
        toDate,
        null,
        PAID_ALLOCATION_SQL_LIMIT,
        { lowerCampaignKeys, lowerMetaAdIds },
      );
      allocationTruncated = allocRes.rows.length >= PAID_ALLOCATION_SQL_LIMIT;
      allocationBuckets = buildBucketsFromRows(allocRes.rows);
    }

    const groupsByCampaign = new Map<string, { entry: CampaignSpendEntry; buckets: MutableBucket[] }>();
    for (const b of allocationBuckets.values()) {
      if (!isPaidEligibleBucket(b)) continue;
      const entry = resolveCampaignEntry(b);
      if (!entry) continue;
      let grp = groupsByCampaign.get(entry.canonicalKey);
      if (!grp) {
        grp = { entry, buckets: [] };
        groupsByCampaign.set(entry.canonicalKey, grp);
      }
      grp.buckets.push(b);
    }

    for (const grp of groupsByCampaign.values()) {
      grp.buckets.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      const campHasAnyRevenue = grp.buckets.some((b) => b.revenueMap.size > 0);
      for (const [curr, totalSpend] of [...grp.entry.byCurrency.entries()].sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      )) {
        let totalCampRev = money('0');
        const revWeights: DecimalValue[] = [];
        const leadWeights: DecimalValue[] = [];
        for (const b of grp.buckets) {
          const revAmt = b.revenueMap.get(curr)?.revenue ?? money('0');
          totalCampRev = totalCampRev.plus(revAmt);
          revWeights.push(revAmt);
          leadWeights.push(new Decimal(b.leads));
        }

        // Cross-currency and cap safeguard: if the allocation query hit its hard cap or revenue was earned only
        // in another currency, return null ROAS instead of a misleading or distorted multiple.
        let campRoas: string | null;
        if (allocationTruncated) {
          campRoas = null;
        } else if (totalCampRev.gt(0)) {
          campRoas = safeRoas(totalCampRev, totalSpend);
        } else if (campHasAnyRevenue) {
          campRoas = null;
        } else {
          campRoas = safeRoas(money('0'), totalSpend);
        }

        const shares = allocateSpendProportional(totalSpend, totalCampRev.gt(0) ? revWeights : leadWeights);
        for (let i = 0; i < grp.buckets.length; i++) {
          const b = grp.buckets[i]!;
          const share = shares[i]!;
          // When allocating by revenue across multiple buckets, skip buckets with zero share in this currency.
          if (grp.buckets.length > 1 && totalCampRev.gt(0) && share.lte(0)) continue;
          let alloc = bucketAdAllocation.get(b.key);
          if (!alloc) {
            alloc = { spendByCurrency: new Map(), roasByCurrency: new Map() };
            bucketAdAllocation.set(b.key, alloc);
          }
          alloc.spendByCurrency.set(curr, (alloc.spendByCurrency.get(curr) ?? money('0')).plus(share));
          alloc.roasByCurrency.set(curr, campRoas);
          if (isMetaAdProvider(grp.entry.provider) && b.sourceKind !== 'meta_ads') {
            metaSpendAllocatedToNonMetaSources.set(
              curr,
              (metaSpendAllocatedToNonMetaSources.get(curr) ?? money('0')).plus(share),
            );
          }
        }
      }
    }
  }

  const totalRevenueMap = new Map<string, { revenue: DecimalValue; wonDeals: number }>();
  for (const row of totalRevenueRes.rows) {
    addCurrencyMap(totalRevenueMap, row.currency, row.revenue, row.won_deals);
  }
  const totalLeads = totalLeadsRes.rows[0]?.leads ?? 0;
  const totalDeals = totalDealsRes.rows[0]?.deals ?? 0;
  const totalWonDeals = totalDealsRes.rows[0]?.won_deals ?? 0;

  // Fold per-campaign allocation buckets into display rows keyed by (sourceKind, utmSource, utmMedium, utmCampaign)
  // while preserving exact spend sums and combined ROAS when distinct campaign IDs share a display name.
  interface DisplayBucket {
    displayKey: string;
    sourceKind: AttributionSourceKind;
    utmSource: string | null;
    utmMedium: string | null;
    utmCampaign: string | null;
    leads: number;
    deals: number;
    wonDeals: number;
    revenueMap: Map<string, { revenue: DecimalValue; wonDeals: number }>;
    spendByCurrency: Map<string, DecimalValue>;
    roasSourcesByCurrency: Map<string, Array<string | null>>;
    mergedBucketCount: number;
  }

  const displayMap = new Map<string, DisplayBucket>();
  for (const bucket of buckets.values()) {
    let disp = displayMap.get(bucket.displayKey);
    if (!disp) {
      disp = {
        displayKey: bucket.displayKey,
        sourceKind: bucket.sourceKind,
        utmSource: bucket.utmSource,
        utmMedium: bucket.utmMedium,
        utmCampaign: bucket.utmCampaign,
        leads: 0,
        deals: 0,
        wonDeals: 0,
        revenueMap: new Map(),
        spendByCurrency: new Map(),
        roasSourcesByCurrency: new Map(),
        mergedBucketCount: 0,
      };
      displayMap.set(bucket.displayKey, disp);
    }
    disp.mergedBucketCount += 1;
    disp.leads += bucket.leads;
    disp.deals += bucket.deals;
    disp.wonDeals += bucket.wonDeals;
    for (const [curr, entry] of bucket.revenueMap.entries()) {
      addCurrencyMap(disp.revenueMap, curr, entry.revenue.toFixed(), entry.wonDeals);
    }
    const alloc = bucketAdAllocation.get(bucket.key);
    if (alloc) {
      for (const [curr, amt] of alloc.spendByCurrency.entries()) {
        disp.spendByCurrency.set(curr, (disp.spendByCurrency.get(curr) ?? money('0')).plus(amt));
      }
      for (const [curr, roas] of alloc.roasByCurrency.entries()) {
        let arr = disp.roasSourcesByCurrency.get(curr);
        if (!arr) {
          arr = [];
          disp.roasSourcesByCurrency.set(curr, arr);
        }
        arr.push(roas);
      }
    }
  }

  const sortedBuckets = [...displayMap.values()].sort((a, b) => {
    const hasRevA = a.revenueMap.size > 0 ? 1 : 0;
    const hasRevB = b.revenueMap.size > 0 ? 1 : 0;
    if (hasRevB !== hasRevA) return hasRevB - hasRevA;
    if (b.wonDeals !== a.wonDeals) return b.wonDeals - a.wonDeals;
    if (b.deals !== a.deals) return b.deals - a.deals;
    if (b.leads !== a.leads) return b.leads - a.leads;
    if (a.sourceKind !== b.sourceKind) return a.sourceKind < b.sourceKind ? -1 : 1;
    const sa = a.utmSource ?? '';
    const sb = b.utmSource ?? '';
    if (sa !== sb) return sa < sb ? -1 : 1;
    const ca = a.utmCampaign ?? '';
    const cb = b.utmCampaign ?? '';
    return ca < cb ? -1 : ca > cb ? 1 : 0;
  });

  const filteredAdSpendMap = new Map<string, DecimalValue>();
  const allRows: AttributionChannelRow[] = [];

  for (const bucket of sortedBuckets) {
    const revenueByCurrency = sortRevenueByCurrency(bucket.revenueMap);
    const adSpendByCurrency = sortSpendByCurrency(bucket.spendByCurrency);
    const roasByCurrency: AttributionCurrencyRoas[] = [...bucket.roasSourcesByCurrency.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([currency, roasList]) => {
        if (bucket.mergedBucketCount === 1 && roasList.length === 1) {
          return { currency, roas: roasList[0] ?? null };
        }
        // Merged distinct campaigns sharing a display name: recompute combined ROAS from combined revenue & spend
        // unless any component had null ROAS (e.g. truncated or cross-currency mismatch).
        if (roasList.some((r) => r === null)) {
          return { currency, roas: null };
        }
        const combinedSpend = bucket.spendByCurrency.get(currency) ?? money('0');
        const combinedRev = bucket.revenueMap.get(currency)?.revenue ?? money('0');
        return { currency, roas: safeRoas(combinedRev, combinedSpend) };
      });
    for (const [curr, amt] of bucket.spendByCurrency.entries()) {
      filteredAdSpendMap.set(curr, (filteredAdSpendMap.get(curr) ?? money('0')).plus(amt));
    }

    allRows.push({
      sourceKind: bucket.sourceKind,
      utmSource: bucket.utmSource,
      utmMedium: bucket.utmMedium,
      utmCampaign: bucket.utmCampaign,
      leads: bucket.leads,
      deals: bucket.deals,
      wonDeals: bucket.wonDeals,
      conversionPct: safeConversionPct(bucket.wonDeals, bucket.leads),
      revenueByCurrency,
      adSpendByCurrency,
      roasByCurrency,
    });
  }

  // Under `meta_ads` filter, start strictly from Meta/sandbox account spend (never Google/TikTok/etc.)
  // so wasted Meta spend with 0 leads stays visible while excluding Meta campaign spend already allocated to other paid source kinds.
  let effectiveTotalAdSpendMap = totalAdSpendMap;
  if (sourceKindFilter === 'meta_ads') {
    const metaTotalMap = new Map<string, DecimalValue>();
    for (const [curr, amt] of metaAccountAdSpendMap.entries()) {
      const other = metaSpendAllocatedToNonMetaSources.get(curr) ?? money('0');
      const rem = amt.minus(other);
      metaTotalMap.set(curr, rem.gt(0) ? rem : money('0'));
    }
    effectiveTotalAdSpendMap = metaTotalMap;
  } else if (sourceKindFilter !== null) {
    effectiveTotalAdSpendMap = filteredAdSpendMap;
  }

  const truncated = allRows.length > ATTRIBUTION_REPORT_MAX_ROWS || sqlHitCap;
  const rows = allRows.length > ATTRIBUTION_REPORT_MAX_ROWS ? allRows.slice(0, ATTRIBUTION_REPORT_MAX_ROWS) : allRows;
  const referralRoi = await computeReferralRoiSummaryInTrx(ctx, input.days);

  // Optional offline QR studio scan & campaign-to-revenue attribution rollup (#12630, Wave H4):
  // computed via a dedicated unfiltered, uncapped qr/offline aggregate when no sourceKind filter is active
  // (omitted under sourceKind filters so scan-to-lead rates never mix org-wide scans with single-source leads),
  // crossing the module boundary strictly via ctx.query('social.campaign_qr.attribution_summary').
  let offlineQr: CampaignQrOfflineAttribution | undefined;
  if (sourceKindFilter === null) {
    let socialQrSummary: {
      activeCodes: number;
      totalScans: number;
      byCampaign: Array<{ utmCampaign: string; name: string; placement: CampaignQrPlacement; scans: number }>;
    } | null = null;
    if (ctx.installed('social')) {
      try {
        const qrRes = await ctx.query<{
          activeCodes: number;
          totalScans: number;
          byCampaign: Array<{ utmCampaign: string; name: string; placement: CampaignQrPlacement; scans: number }>;
        }>('social.campaign_qr.attribution_summary', { fromDay, toDay });
        if (qrRes.status === 'ok') {
          socialQrSummary = qrRes.value;
        }
      } catch (error: unknown) {
        if (!(error instanceof DomainError && (error.code === 'MODULE_DISABLED' || error.code === 'APP_DISABLED'))) {
          throw error;
        }
      }
    }

    const [qrLeadsRes, qrDealsRes, qrRevenueRes] = await Promise.all([
      sql<{ campaign_key: string; utm_campaign: string | null; leads: number }>`
        WITH canonical_touches AS (
          SELECT DISTINCT ON (coalesce(p.duplicate_of, p.id))
            t.utm_source,
            t.utm_medium,
            t.utm_campaign
          FROM ludy_crm.attribution_touch t
          JOIN ludy_kernel.party p
            ON p.org_id = t.org_id
           AND p.id = t.party_id
          WHERE t.org_id = ${ctx.orgId}::uuid
            AND t.deal_id IS NULL
            AND t.touch_role = ${input.model}
            AND t.touched_at >= ${fromDate}
            AND t.touched_at <= ${toDate}
          ORDER BY
            coalesce(p.duplicate_of, p.id),
            CASE WHEN ${input.model} = 'first' THEN t.touched_at END ASC,
            CASE WHEN ${input.model} = 'last' THEN t.touched_at END DESC,
            t.id ASC
        )
        SELECT
          pg_catalog.lower(coalesce(ct.utm_campaign, '')) AS campaign_key,
          pg_catalog.min(ct.utm_campaign) AS utm_campaign,
          pg_catalog.count(*)::int AS leads
        FROM canonical_touches ct
        WHERE pg_catalog.lower(coalesce(ct.utm_source, '')) = 'qr'
          AND pg_catalog.lower(coalesce(ct.utm_medium, '')) = 'offline'
        GROUP BY pg_catalog.lower(coalesce(ct.utm_campaign, ''))
      `.execute(ctx.trx),
      sql<{ campaign_key: string; utm_campaign: string | null; deals: number; won_deals: number }>`
        SELECT
          pg_catalog.lower(coalesce(t.utm_campaign, '')) AS campaign_key,
          pg_catalog.min(t.utm_campaign) AS utm_campaign,
          pg_catalog.count(DISTINCT d.id)::int AS deals,
          pg_catalog.count(DISTINCT CASE WHEN s.kind = 'won' THEN d.id END)::int AS won_deals
        FROM ludy_crm.deal d
        JOIN ludy_crm.pipeline_stage s
          ON s.org_id = d.org_id
         AND s.id = d.stage_id
        JOIN ludy_crm.attribution_touch t
          ON t.org_id = d.org_id
         AND t.deal_id = d.id
         AND t.touch_role = ${input.model}
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND d.created_at >= ${fromDate}
          AND d.created_at <= ${toDate}
          AND pg_catalog.lower(coalesce(t.utm_source, '')) = 'qr'
          AND pg_catalog.lower(coalesce(t.utm_medium, '')) = 'offline'
        GROUP BY pg_catalog.lower(coalesce(t.utm_campaign, ''))
      `.execute(ctx.trx),
      sql<{ campaign_key: string; utm_campaign: string | null; currency: string; revenue: string; won_deals: number }>`
        SELECT
          pg_catalog.lower(coalesce(t.utm_campaign, '')) AS campaign_key,
          pg_catalog.min(t.utm_campaign) AS utm_campaign,
          so.currency,
          coalesce(pg_catalog.sum(so.total), 0)::text AS revenue,
          pg_catalog.count(DISTINCT so.deal_id)::int AS won_deals
        FROM ludy_crm.sales_order so
        JOIN ludy_crm.attribution_touch t
          ON t.org_id = so.org_id
         AND t.deal_id = so.deal_id
         AND t.touch_role = ${input.model}
        WHERE so.org_id = ${ctx.orgId}::uuid
          AND so.status = 'confirmed'
          AND so.deal_id IS NOT NULL
          AND coalesce(so.confirmed_at, so.created_at) >= ${fromDate}
          AND coalesce(so.confirmed_at, so.created_at) <= ${toDate}
          AND pg_catalog.lower(coalesce(t.utm_source, '')) = 'qr'
          AND pg_catalog.lower(coalesce(t.utm_medium, '')) = 'offline'
        GROUP BY pg_catalog.lower(coalesce(t.utm_campaign, '')), so.currency
      `.execute(ctx.trx),
    ]);

    let qrLeads = 0;
    let qrDeals = 0;
    let qrWonDeals = 0;
    const qrRevenueMap = new Map<string, { revenue: DecimalValue; wonDeals: number }>();
    const qrByCampaign = new Map<
      string,
      {
        utmCampaign: string;
        leads: number;
        wonDeals: number;
        revenueMap: Map<string, { revenue: DecimalValue; wonDeals: number }>;
      }
    >();

    const ensureQrCampaign = (key: string, label: string | null) => {
      let entry = qrByCampaign.get(key);
      if (!entry) {
        entry = {
          utmCampaign: label || key,
          leads: 0,
          wonDeals: 0,
          revenueMap: new Map(),
        };
        qrByCampaign.set(key, entry);
      }
      return entry;
    };

    for (const row of qrLeadsRes.rows) {
      qrLeads += row.leads;
      const campKey = row.campaign_key.trim();
      if (campKey) {
        ensureQrCampaign(campKey, row.utm_campaign).leads += row.leads;
      }
    }
    for (const row of qrDealsRes.rows) {
      qrDeals += row.deals;
      qrWonDeals += row.won_deals;
      const campKey = row.campaign_key.trim();
      if (campKey) {
        ensureQrCampaign(campKey, row.utm_campaign).wonDeals += row.won_deals;
      }
    }
    for (const row of qrRevenueRes.rows) {
      addCurrencyMap(qrRevenueMap, row.currency, row.revenue, row.won_deals);
      const campKey = row.campaign_key.trim();
      if (campKey) {
        addCurrencyMap(ensureQrCampaign(campKey, row.utm_campaign).revenueMap, row.currency, row.revenue, row.won_deals);
      }
    }

    const qrActiveCodes = socialQrSummary?.activeCodes ?? 0;
    const qrTotalScans = socialQrSummary?.totalScans ?? 0;
    const hasOfflineQr = qrActiveCodes > 0 || qrTotalScans > 0 || qrLeads > 0 || qrDeals > 0 || qrRevenueMap.size > 0;
    if (hasOfflineQr) {
      const mergedCampaigns = new Map<string, CampaignQrOfflineAttributionCampaign>();
      for (const item of socialQrSummary?.byCampaign ?? []) {
        const key = item.utmCampaign.toLowerCase();
        const crm = qrByCampaign.get(key);
        mergedCampaigns.set(key, {
          utmCampaign: item.utmCampaign,
          name: item.name,
          placement: item.placement,
          scans: item.scans,
          leads: crm?.leads ?? 0,
          wonDeals: crm?.wonDeals ?? 0,
          revenueByCurrency: crm ? sortRevenueByCurrency(crm.revenueMap) : [],
        });
      }
      for (const [key, crm] of qrByCampaign.entries()) {
        if (mergedCampaigns.has(key)) continue;
        mergedCampaigns.set(key, {
          utmCampaign: crm.utmCampaign,
          name: crm.utmCampaign,
          placement: 'other',
          scans: 0,
          leads: crm.leads,
          wonDeals: crm.wonDeals,
          revenueByCurrency: sortRevenueByCurrency(crm.revenueMap),
        });
      }
      const topCampaigns = [...mergedCampaigns.values()]
        .sort((a, b) => {
          const revA = a.revenueByCurrency.length > 0 ? 1 : 0;
          const revB = b.revenueByCurrency.length > 0 ? 1 : 0;
          if (revB !== revA) return revB - revA;
          if (b.wonDeals !== a.wonDeals) return b.wonDeals - a.wonDeals;
          if (b.leads !== a.leads) return b.leads - a.leads;
          if (b.scans !== a.scans) return b.scans - a.scans;
          return a.utmCampaign < b.utmCampaign ? -1 : a.utmCampaign > b.utmCampaign ? 1 : 0;
        })
        .slice(0, 5);

      offlineQr = {
        activeCodes: qrActiveCodes,
        totalScans: qrTotalScans,
        leads: qrLeads,
        deals: qrDeals,
        wonDeals: qrWonDeals,
        scanToLeadPct: safeConversionPct(qrLeads, qrTotalScans),
        revenueByCurrency: sortRevenueByCurrency(qrRevenueMap),
        topCampaigns,
      };
    }
  }

  return {
    days: input.days,
    model: input.model,
    from: fromIso,
    to: toIso,
    hasConnectedAds,
    totals: {
      leads: totalLeads,
      deals: totalDeals,
      wonDeals: totalWonDeals,
      conversionPct: safeConversionPct(totalWonDeals, totalLeads),
      revenueByCurrency: sortRevenueByCurrency(totalRevenueMap),
      adSpendByCurrency: sortSpendByCurrency(effectiveTotalAdSpendMap),
    },
    rows,
    referralRoi,
    ...(offlineQr ? { offlineQr } : {}),
    truncated,
  };
}

export const crmAttributionReport = defineQuery({
  name: 'crm.attribution.report',
  input: zAttributionReportQuery,
  access: ALL,
  handler: async (ctx, input): Promise<AttributionReport> => {
    return loadAttributionReport(ctx, input);
  },
});

const SOURCE_LABELS_VI: Record<AttributionSourceKind, string> = {
  landing_page: 'Trang đích',
  bio_page: 'Trang Bio',
  web_chat: 'Chat trên web',
  email_campaign: 'Chiến dịch Email',
  booking: 'Đặt lịch hẹn',
  meta_ads: 'Quảng cáo Meta',
  social_inbox: 'Hộp thư mạng xã hội',
  referral: 'Giới thiệu khách hàng',
  direct: 'Trực tiếp',
};

const SOURCE_LABELS_EN: Record<AttributionSourceKind, string> = {
  landing_page: 'Landing Page',
  bio_page: 'Bio Page',
  web_chat: 'Website Chat',
  email_campaign: 'Email Campaign',
  booking: 'Booking Page',
  meta_ads: 'Meta Ads',
  social_inbox: 'Social Inbox',
  referral: 'Customer Referral',
  direct: 'Direct',
};

function formatChannelLabel(row: AttributionChannelRow, language: 'vi' | 'en'): string {
  const base = language === 'en' ? SOURCE_LABELS_EN[row.sourceKind] : SOURCE_LABELS_VI[row.sourceKind];
  const parts = [row.utmSource, row.utmCampaign].filter((v): v is string => Boolean(v));
  return parts.length > 0 ? `${base} (${parts.join(' / ')})` : base;
}

function formatRevenueParts(entries: readonly AttributionCurrencyRevenue[], language: 'vi' | 'en'): string {
  if (entries.length === 0) return language === 'en' ? '0 confirmed order revenue' : 'chưa có doanh thu đơn xác nhận';
  return entries.map((e) => `${e.revenue} ${e.currency}`).join(' + ');
}

export function buildDeterministicAttributionBrief(
  report: AttributionReport,
  language: 'vi' | 'en',
): { summary: string; takeaways: string[] } {
  const isEn = language === 'en';
  const modelLabel = isEn
    ? report.model === 'first'
      ? 'first-touch'
      : 'last-touch'
    : report.model === 'first'
      ? 'điểm chạm đầu tiên'
      : 'điểm chạm gần nhất';

  if (
    report.rows.length === 0 ||
    (report.totals.leads === 0 && report.totals.deals === 0 && report.totals.revenueByCurrency.length === 0)
  ) {
    if (report.offlineQr && report.offlineQr.totalScans > 0) {
      return {
        summary: isEn
          ? `Over the last ${report.days} days (${modelLabel}), offline QR codes recorded ${report.offlineQr.totalScans} scans across ${report.offlineQr.activeCodes} active codes with 0 attributed leads so far.`
          : `Trong ${report.days} ngày qua (mô hình ${modelLabel}), mã QR ngoại tuyến ghi nhận ${report.offlineQr.totalScans} lượt quét trên ${report.offlineQr.activeCodes} mã đang bật nhưng chưa có khách hàng tiềm năng để lại thông tin.`,
        takeaways: [
          isEn
            ? 'Review the landing page headline or booking form linked to your printed QR cards so more offline scanners complete submission.'
            : 'Kiểm tra lại tiêu đề trang đích hoặc biểu mẫu đặt lịch gắn với thẻ QR để tăng tỷ lệ khách quét để lại thông tin.',
        ],
      };
    }
    return {
      summary: isEn
        ? `No attributed leads or deals were recorded in the last ${report.days} days (${modelLabel}).`
        : `Chưa có dữ liệu khách hàng tiềm năng hoặc cơ hội bán hàng được ghi nhận nguồn trong ${report.days} ngày qua (mô hình ${modelLabel}).`,
      takeaways: [
        isEn
          ? 'Share links with UTM tags on landing pages, bio pages, bookings, or email campaigns to start tracking conversion by source automatically.'
          : 'Gắn liên kết UTM trên trang đích, trang bio, lịch hẹn hoặc chiến dịch email để hệ thống tự động theo dõi chuyển đổi theo từng nguồn.',
      ],
    };
  }

  const revText = formatRevenueParts(report.totals.revenueByCurrency, language);
  const summary = isEn
    ? `Over the last ${report.days} days (${modelLabel}), ${report.totals.leads} attributed leads produced ${report.totals.deals} deals, ${report.totals.wonDeals} won deals (${report.totals.conversionPct}% lead-to-win), and ${revText}.`
    : `Trong ${report.days} ngày qua (mô hình ${modelLabel}), ${report.totals.leads} khách hàng tiềm năng có nguồn đã tạo ra ${report.totals.deals} cơ hội, ${report.totals.wonDeals} đơn chốt thành công (${report.totals.conversionPct}% tỷ lệ chuyển đổi) với doanh thu ${revText}.`;

  const takeaways: string[] = [];
  const top = report.rows[0];
  if (top) {
    const label = formatChannelLabel(top, language);
    const topRev = formatRevenueParts(top.revenueByCurrency, language);
    takeaways.push(
      isEn
        ? `Top performing source: ${label} with ${top.leads} leads, ${top.deals} deals, ${top.wonDeals} won (${top.conversionPct}%), and ${topRev}.`
        : `Nguồn hiệu quả nhất: ${label} với ${top.leads} khách tiềm năng, ${top.deals} cơ hội, ${top.wonDeals} đơn chốt (${top.conversionPct}%), doanh thu ${topRev}.`,
    );
  }

  const leaky = report.rows.find((r) => r.leads >= 3 && r.wonDeals === 0);
  if (leaky) {
    const label = formatChannelLabel(leaky, language);
    takeaways.push(
      isEn
        ? `Conversion bottleneck: ${label} brought ${leaky.leads} leads and ${leaky.deals} deals with 0 won deals so far.`
        : `Điểm nghẽn chuyển đổi: ${label} mang về ${leaky.leads} khách tiềm năng và ${leaky.deals} cơ hội nhưng chưa chốt đơn nào.`,
    );
  }

  if (report.offlineQr && (report.offlineQr.totalScans > 0 || report.offlineQr.leads > 0)) {
    const qrRevText = formatRevenueParts(report.offlineQr.revenueByCurrency, language);
    takeaways.push(
      isEn
        ? `Offline QR campaigns drove ${report.offlineQr.totalScans} scans, ${report.offlineQr.leads} leads (${report.offlineQr.scanToLeadPct}% scan-to-lead), ${report.offlineQr.wonDeals} won deals, and ${qrRevText}.`
        : `Chiến dịch QR ngoại tuyến mang về ${report.offlineQr.totalScans} lượt quét, ${report.offlineQr.leads} khách tiềm năng (${report.offlineQr.scanToLeadPct}% tỷ lệ quét thành khách), ${report.offlineQr.wonDeals} đơn chốt và ${qrRevText}.`,
    );
  }

  if (report.hasConnectedAds && report.totals.adSpendByCurrency.length > 0) {
    const spendText = report.totals.adSpendByCurrency.map((s) => `${s.spend} ${s.currency}`).join(' + ');
    takeaways.push(
      isEn
        ? `Connected ad spend in this window totaled ${spendText}.`
        : `Tổng chi phí quảng cáo kết nối trong kỳ là ${spendText}.`,
    );
  } else {
    takeaways.push(
      isEn
        ? 'No ad account spend is connected yet; the funnel tracks organic and UTM-tagged channels automatically.'
        : 'Chưa kết nối tài khoản quảng cáo; báo cáo vẫn đo lường tự động toàn bộ kênh tự nhiên và liên kết UTM.',
    );
  }

  return { summary, takeaways: takeaways.slice(0, 4) };
}

export function collectAttributionAllowedFigures(report: AttributionReport): string[] {
  const out = new Set<string>();
  const add = (value: string | number | null | undefined) => {
    const fig = canonicalFigure(value);
    if (fig !== null) out.add(fig);
  };
  add(report.days);
  add(report.totals.leads);
  add(report.totals.deals);
  add(report.totals.wonDeals);
  add(report.totals.conversionPct);
  for (const rev of report.totals.revenueByCurrency) {
    add(rev.revenue);
    add(rev.wonDeals);
  }
  for (const sp of report.totals.adSpendByCurrency) {
    add(sp.spend);
  }
  for (const row of report.rows.slice(0, 20)) {
    add(row.leads);
    add(row.deals);
    add(row.wonDeals);
    add(row.conversionPct);
    for (const rev of row.revenueByCurrency) {
      add(rev.revenue);
      add(rev.wonDeals);
    }
    for (const sp of row.adSpendByCurrency) {
      add(sp.spend);
    }
    for (const r of row.roasByCurrency) {
      add(r.roas);
    }
  }
  if (report.offlineQr) {
    add(report.offlineQr.activeCodes);
    add(report.offlineQr.totalScans);
    add(report.offlineQr.leads);
    add(report.offlineQr.deals);
    add(report.offlineQr.wonDeals);
    add(report.offlineQr.scanToLeadPct);
    for (const rev of report.offlineQr.revenueByCurrency) {
      add(rev.revenue);
      add(rev.wonDeals);
    }
    for (const c of report.offlineQr.topCampaigns) {
      add(c.scans);
      add(c.leads);
      add(c.wonDeals);
      for (const rev of c.revenueByCurrency) {
        add(rev.revenue);
        add(rev.wonDeals);
      }
    }
  }
  return [...out].sort();
}

export const crmAttributionBriefSource = defineQuery({
  name: 'crm.attribution.brief_source',
  input: zAttributionBriefQuery,
  access: EDITORS,
  handler: async (ctx, input): Promise<AttributionBriefSourceOutput> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới yêu cầu tóm tắt từ đồng nghiệp AI');
    }
    const language = input.language ?? 'vi';
    const [gateRes, report] = await Promise.all([
      sql<{ ai_stopped: boolean; auto_draft_off: boolean; budget_spent: boolean }>`
        SELECT
          (
            ludy_kernel.global_kill_switch_on('ai')
            OR EXISTS (
              SELECT 1 FROM ludy_kernel.kill_switch k
              WHERE k.org_id = ${ctx.orgId}::uuid
                AND k.released_at IS NULL
                AND (
                  k.scope = 'org'
                  OR (k.scope = 'module' AND k.target IN ('crm', 'social'))
                )
            )
          ) AS ai_stopped,
          (
            NOT coalesce(
              (SELECT cs.auto_draft FROM ludy_kernel.conversation_setting cs WHERE cs.org_id = ${ctx.orgId}::uuid),
              true
            )
          ) AS auto_draft_off,
          ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'crm', NULL::uuid) AS budget_spent
      `.execute(ctx.trx),
      loadAttributionReport(ctx, { days: input.days, model: input.model }),
    ]);

    const gate = gateRes.rows[0];
    const det = buildDeterministicAttributionBrief(report, language);
    return {
      days: report.days,
      model: report.model,
      from: report.from,
      to: report.to,
      language,
      aiStopped: Boolean(gate?.ai_stopped),
      aiAutoDraftOff: Boolean(gate?.auto_draft_off),
      aiBudgetSpent: Boolean(gate?.budget_spent),
      hasConnectedAds: report.hasConnectedAds,
      totals: report.totals,
      topRows: report.rows.slice(0, 15),
      ...(report.offlineQr ? { offlineQr: report.offlineQr } : {}),
      allowedFigures: collectAttributionAllowedFigures(report),
      deterministicSummary: det.summary,
      deterministicTakeaways: det.takeaways,
    };
  },
});

export const crmAttributionQrCampaigns = defineQuery({
  name: 'crm.attribution.qr_campaigns',
  input: z.strictObject({
    utmCampaigns: z.array(z.string().trim().min(1).max(80)).max(10_000).optional(),
  }),
  access: ALL,
  handler: async (
    ctx,
    input,
  ): Promise<{
    byCampaign: Record<
      string,
      {
        leads: number;
        deals: number;
        wonDeals: number;
        revenueByCurrency: AttributionCurrencyRevenue[];
      }
    >;
    totals: {
      leads: number;
      wonDeals: number;
      revenueByCurrency: AttributionCurrencyRevenue[];
    };
  }> => {
    const normalizedFilter =
      input.utmCampaigns !== undefined
        ? [...new Set(input.utmCampaigns.map((c) => c.trim().toLowerCase()).filter(Boolean))]
        : null;
    if (normalizedFilter !== null && normalizedFilter.length === 0) {
      return { byCampaign: {}, totals: { leads: 0, wonDeals: 0, revenueByCurrency: [] } };
    }

    const leadCampaignPredicate =
      normalizedFilter !== null
        ? sql`AND pg_catalog.lower(pg_catalog.btrim(ct.utm_campaign)) = ANY(${normalizedFilter}::text[])`
        : sql``;
    const campaignPredicate =
      normalizedFilter !== null
        ? sql`AND pg_catalog.lower(pg_catalog.btrim(t.utm_campaign)) = ANY(${normalizedFilter}::text[])`
        : sql``;

    const [leadRes, dealRes, revRes] = await Promise.all([
      sql<{ utm_campaign: string; leads: number }>`
        WITH canonical_touches AS (
          SELECT DISTINCT ON (coalesce(p.duplicate_of, p.id))
            t.utm_source,
            t.utm_medium,
            t.utm_campaign
          FROM ludy_crm.attribution_touch t
          JOIN ludy_kernel.party p
            ON p.org_id = t.org_id
           AND p.id = t.party_id
          WHERE t.org_id = ${ctx.orgId}::uuid
            AND t.deal_id IS NULL
            AND t.touch_role = 'first'
          ORDER BY coalesce(p.duplicate_of, p.id), t.touched_at ASC, t.id ASC
        )
        SELECT
          pg_catalog.lower(pg_catalog.btrim(ct.utm_campaign)) AS utm_campaign,
          pg_catalog.count(*)::int AS leads
        FROM canonical_touches ct
        WHERE pg_catalog.lower(coalesce(ct.utm_source, '')) = 'qr'
          AND pg_catalog.lower(coalesce(ct.utm_medium, '')) = 'offline'
          AND ct.utm_campaign IS NOT NULL
          AND pg_catalog.btrim(ct.utm_campaign) <> ''
          ${leadCampaignPredicate}
        GROUP BY pg_catalog.lower(pg_catalog.btrim(ct.utm_campaign))
        ORDER BY pg_catalog.lower(pg_catalog.btrim(ct.utm_campaign)) ASC
      `.execute(ctx.trx),
      sql<{ utm_campaign: string; deals: number; won_deals: number }>`
        SELECT
          pg_catalog.lower(pg_catalog.btrim(t.utm_campaign)) AS utm_campaign,
          pg_catalog.count(DISTINCT d.id)::int AS deals,
          pg_catalog.count(DISTINCT CASE WHEN s.kind = 'won' THEN d.id END)::int AS won_deals
        FROM ludy_crm.deal d
        JOIN ludy_crm.pipeline_stage s
          ON s.org_id = d.org_id
         AND s.id = d.stage_id
        JOIN ludy_crm.attribution_touch t
          ON t.org_id = d.org_id
         AND t.deal_id = d.id
         AND t.touch_role = 'first'
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND pg_catalog.lower(coalesce(t.utm_source, '')) = 'qr'
          AND pg_catalog.lower(coalesce(t.utm_medium, '')) = 'offline'
          AND t.utm_campaign IS NOT NULL
          AND pg_catalog.btrim(t.utm_campaign) <> ''
          ${campaignPredicate}
        GROUP BY pg_catalog.lower(pg_catalog.btrim(t.utm_campaign))
        ORDER BY pg_catalog.lower(pg_catalog.btrim(t.utm_campaign)) ASC
      `.execute(ctx.trx),
      sql<{ utm_campaign: string; currency: string; revenue: string; won_deals: number }>`
        SELECT
          pg_catalog.lower(pg_catalog.btrim(t.utm_campaign)) AS utm_campaign,
          so.currency,
          coalesce(pg_catalog.sum(so.total), 0)::text AS revenue,
          pg_catalog.count(DISTINCT so.deal_id)::int AS won_deals
        FROM ludy_crm.sales_order so
        JOIN ludy_crm.attribution_touch t
          ON t.org_id = so.org_id
         AND t.deal_id = so.deal_id
         AND t.touch_role = 'first'
        WHERE so.org_id = ${ctx.orgId}::uuid
          AND so.status = 'confirmed'
          AND so.deal_id IS NOT NULL
          AND pg_catalog.lower(coalesce(t.utm_source, '')) = 'qr'
          AND pg_catalog.lower(coalesce(t.utm_medium, '')) = 'offline'
          AND t.utm_campaign IS NOT NULL
          AND pg_catalog.btrim(t.utm_campaign) <> ''
          ${campaignPredicate}
        GROUP BY pg_catalog.lower(pg_catalog.btrim(t.utm_campaign)), so.currency
        ORDER BY pg_catalog.lower(pg_catalog.btrim(t.utm_campaign)) ASC, so.currency ASC
      `.execute(ctx.trx),
    ]);

    const map = new Map<
      string,
      { leads: number; deals: number; wonDeals: number; revenueMap: Map<string, { revenue: DecimalValue; wonDeals: number }> }
    >();
    const ensure = (key: string) => {
      let item = map.get(key);
      if (!item) {
        item = { leads: 0, deals: 0, wonDeals: 0, revenueMap: new Map() };
        map.set(key, item);
      }
      return item;
    };
    for (const r of leadRes.rows) ensure(r.utm_campaign).leads = r.leads;
    for (const r of dealRes.rows) {
      const item = ensure(r.utm_campaign);
      item.deals = r.deals;
      item.wonDeals = r.won_deals;
    }
    for (const r of revRes.rows) {
      addCurrencyMap(ensure(r.utm_campaign).revenueMap, r.currency, r.revenue, r.won_deals);
    }

    const byCampaign: Record<
      string,
      { leads: number; deals: number; wonDeals: number; revenueByCurrency: AttributionCurrencyRevenue[] }
    > = {};
    let totalLeads = 0;
    let totalWonDeals = 0;
    const totalRevenueMap = new Map<string, { revenue: DecimalValue; wonDeals: number }>();
    for (const [key, entry] of map.entries()) {
      const revenueByCurrency = sortRevenueByCurrency(entry.revenueMap);
      byCampaign[key] = {
        leads: entry.leads,
        deals: entry.deals,
        wonDeals: entry.wonDeals,
        revenueByCurrency,
      };
      totalLeads += entry.leads;
      totalWonDeals += entry.wonDeals;
      for (const rev of revenueByCurrency) {
        addCurrencyMap(totalRevenueMap, rev.currency, rev.revenue, rev.wonDeals);
      }
    }
    return {
      byCampaign,
      totals: {
        leads: totalLeads,
        wonDeals: totalWonDeals,
        revenueByCurrency: sortRevenueByCurrency(totalRevenueMap),
      },
    };
  },
});

export interface CrmCampaignWorkspacePromoItem {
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

export interface CrmCampaignWorkspaceRoiResult {
  leads: number;
  bookings: number;
  deals: number;
  wonDeals: number;
  confirmedOrders: number;
  promoRedemptions: number;
  revenueByCurrency: Array<{ currency: string; amount: string; count: number }>;
  promoCodes: CrmCampaignWorkspacePromoItem[];
  pickerPromoCodes: CrmCampaignWorkspacePromoItem[];
}

export const crmCampaignWorkspaceRoi = defineQuery({
  name: 'crm.campaign.workspace_roi',
  input: z.strictObject({
    utmCampaign: z.string().trim().min(1).max(80).optional(),
    landingPageIds: z.array(z.uuid()).max(100).default([]),
    promoCodeIds: z.array(z.uuid()).max(100).default([]),
    fromDay: z.iso.date(),
    toDay: z.iso.date(),
    includePicker: z.boolean().optional(),
  }),
  access: ALL,
  handler: async (ctx, input): Promise<CrmCampaignWorkspaceRoiResult> => {
    if (
      input.fromDay > input.toDay ||
      (Date.parse(`${input.toDay}T00:00:00Z`) - Date.parse(`${input.fromDay}T00:00:00Z`)) / 86_400_000 >= 366
    ) {
      throw new DomainError('CRM_RANGE_INVALID', 422, 'Khoảng ngày báo cáo chiến dịch không hợp lệ');
    }

    const utm = input.utmCampaign ? input.utmCampaign.trim().toLowerCase() : null;
    const lpIds = [...new Set(input.landingPageIds)];
    const promoIds = [...new Set(input.promoCodeIds)];

    const mapPromo = (r: {
      id: string;
      code: string;
      name: string;
      status: string;
      discount_kind: string;
      discount_value: string;
      currency: string | null;
      starts_at: Date | null;
      expires_at: Date | null;
      redemption_count: number;
      max_total_uses: number | null;
    }): CrmCampaignWorkspacePromoItem => ({
      id: r.id,
      code: r.code,
      name: r.name,
      status: r.status,
      discountKind: r.discount_kind,
      discountValue: money(r.discount_value).toFixed(),
      currency: r.currency,
      startsAt: r.starts_at ? r.starts_at.toISOString() : null,
      expiresAt: r.expires_at ? r.expires_at.toISOString() : null,
      redemptionCount: r.redemption_count,
      maxTotalUses: r.max_total_uses,
    });

    const promoPromise =
      promoIds.length === 0
        ? Promise.resolve([])
        : ctx.trx
            .selectFrom('ludy_crm.promo_code')
            .select([
              'id',
              'code',
              'name',
              'status',
              'discount_kind',
              'discount_value',
              'currency',
              'starts_at',
              'expires_at',
              'redemption_count',
              'max_total_uses',
            ])
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', promoIds)
            .execute();

    const pickerPromoPromise = !input.includePicker
      ? Promise.resolve([])
      : ctx.trx
          .selectFrom('ludy_crm.promo_code')
          .select([
            'id',
            'code',
            'name',
            'status',
            'discount_kind',
            'discount_value',
            'currency',
            'starts_at',
            'expires_at',
            'redemption_count',
            'max_total_uses',
          ])
          .where('org_id', '=', ctx.orgId)
          .orderBy('updated_at', 'desc')
          .limit(100)
          .execute();

    if (!utm && lpIds.length === 0 && promoIds.length === 0) {
      const [promoRows, pickerRows] = await Promise.all([promoPromise, pickerPromoPromise]);
      return {
        leads: 0,
        bookings: 0,
        deals: 0,
        wonDeals: 0,
        confirmedOrders: 0,
        promoRedemptions: 0,
        revenueByCurrency: [],
        promoCodes: promoRows.map(mapPromo),
        pickerPromoCodes: pickerRows.map(mapPromo),
      };
    }

    const [leadRes, bookingRes, dealRes, orderRes, promoRows, pickerRows, promoRedemptionRes] = await Promise.all([
      utm
        ? sql<{ leads: number }>`
            SELECT pg_catalog.count(DISTINCT coalesce(p.duplicate_of, p.id))::int AS leads
            FROM ludy_crm.attribution_touch t
            JOIN ludy_kernel.party p
              ON p.org_id = t.org_id
             AND p.id = t.party_id
            WHERE t.org_id = ${ctx.orgId}::uuid
              AND t.deal_id IS NULL
              AND pg_catalog.lower(t.utm_campaign) = ${utm}
              AND t.touched_at >= (${input.fromDay}::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
              AND t.touched_at < ((${input.toDay}::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
          `.execute(ctx.trx)
        : Promise.resolve({ rows: [{ leads: 0 }] }),
      utm
        ? sql<{ bookings: number }>`
            WITH attributed_parties AS (
              SELECT DISTINCT coalesce(p.duplicate_of, p.id) AS canonical_id
              FROM ludy_crm.attribution_touch t
              JOIN ludy_kernel.party p
                ON p.org_id = t.org_id
               AND p.id = t.party_id
              WHERE t.org_id = ${ctx.orgId}::uuid
                AND t.deal_id IS NULL
                AND pg_catalog.lower(t.utm_campaign) = ${utm}
                AND t.touched_at >= (${input.fromDay}::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
                AND t.touched_at < ((${input.toDay}::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
            )
            SELECT pg_catalog.count(DISTINCT b.id)::int AS bookings
            FROM ludy_crm.booking b
            LEFT JOIN ludy_kernel.party p
              ON p.org_id = b.org_id
             AND p.id = b.party_id
            WHERE b.org_id = ${ctx.orgId}::uuid
              AND b.status NOT IN ('cancelled', 'refused')
              AND b.created_at >= (${input.fromDay}::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
              AND b.created_at < ((${input.toDay}::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
              AND (
                pg_catalog.lower(coalesce(b.attribution ->> 'utmCampaign', '')) = ${utm}
                OR pg_catalog.lower(coalesce(b.attribution -> 'last' ->> 'utmCampaign', '')) = ${utm}
                OR (
                  b.party_id IS NOT NULL
                  AND EXISTS (
                    SELECT 1 FROM attributed_parties ap
                    WHERE ap.canonical_id = coalesce(p.duplicate_of, p.id)
                  )
                )
              )
          `.execute(ctx.trx)
        : Promise.resolve({ rows: [{ bookings: 0 }] }),
      utm
        ? sql<{ deals: number; won_deals: number }>`
            SELECT
              pg_catalog.count(DISTINCT d.id)::int AS deals,
              pg_catalog.count(DISTINCT CASE WHEN s.kind = 'won' THEN d.id END)::int AS won_deals
            FROM ludy_crm.deal d
            JOIN ludy_crm.pipeline_stage s
              ON s.org_id = d.org_id
             AND s.id = d.stage_id
            JOIN ludy_crm.attribution_touch t
              ON t.org_id = d.org_id
             AND t.deal_id = d.id
            WHERE d.org_id = ${ctx.orgId}::uuid
              AND pg_catalog.lower(t.utm_campaign) = ${utm}
              AND d.created_at >= (${input.fromDay}::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
              AND d.created_at < ((${input.toDay}::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
          `.execute(ctx.trx)
        : Promise.resolve({ rows: [{ deals: 0, won_deals: 0 }] }),
      sql<{ currency: string; revenue: string; order_count: number }>`
        WITH matched_orders AS (
          SELECT DISTINCT so.id, so.currency, so.total
          FROM ludy_crm.sales_order so
          WHERE so.org_id = ${ctx.orgId}::uuid
            AND so.status = 'confirmed'
            AND so.order_date >= ${input.fromDay}::date
            AND so.order_date <= ${input.toDay}::date
            AND (
              (
                ${utm}::text IS NOT NULL
                AND so.deal_id IS NOT NULL
                AND EXISTS (
                  SELECT 1 FROM ludy_crm.attribution_touch t
                  WHERE t.org_id = so.org_id
                    AND t.deal_id = so.deal_id
                    AND pg_catalog.lower(t.utm_campaign) = ${utm}::text
                )
              )
              OR (
                ${lpIds.length > 0}
                AND so.landing_page_id = ANY(${lpIds}::uuid[])
              )
              OR (
                ${promoIds.length > 0}
                AND so.promo_code_id = ANY(${promoIds}::uuid[])
              )
            )
        )
        SELECT
          mo.currency,
          coalesce(pg_catalog.sum(mo.total), 0)::text AS revenue,
          pg_catalog.count(*)::int AS order_count
        FROM matched_orders mo
        GROUP BY mo.currency
        ORDER BY mo.currency ASC
      `.execute(ctx.trx),
      promoPromise,
      pickerPromoPromise,
      promoIds.length > 0
        ? sql<{ cnt: number }>`
            SELECT pg_catalog.count(*)::int AS cnt
            FROM ludy_crm.promo_redemption pr
            WHERE pr.org_id = ${ctx.orgId}::uuid
              AND pr.promo_code_id = ANY(${promoIds}::uuid[])
              AND pr.status = 'applied'
              AND pr.applied_at >= (${input.fromDay}::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
              AND pr.applied_at < ((${input.toDay}::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
          `.execute(ctx.trx)
        : Promise.resolve({ rows: [{ cnt: 0 }] }),
    ]);

    const revenueMap = new Map<string, { amount: DecimalValue; count: number }>();
    let confirmedOrders = 0;
    for (const r of orderRes.rows) {
      const curr = r.currency || 'VND';
      const existing = revenueMap.get(curr) ?? { amount: money('0'), count: 0 };
      existing.amount = existing.amount.plus(money(r.revenue));
      existing.count += r.order_count;
      revenueMap.set(curr, existing);
      confirmedOrders += r.order_count;
    }

    const revenueByCurrency = [...revenueMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([currency, data]) => ({
        currency,
        amount: formatDecimalFixed(data.amount),
        count: data.count,
      }));

    const mappedPromos = promoRows.map(mapPromo);
    const promoRedemptions = promoRedemptionRes.rows[0]?.cnt ?? 0;

    return {
      leads: leadRes.rows[0]?.leads ?? 0,
      bookings: bookingRes.rows[0]?.bookings ?? 0,
      deals: dealRes.rows[0]?.deals ?? 0,
      wonDeals: dealRes.rows[0]?.won_deals ?? 0,
      confirmedOrders,
      promoRedemptions,
      revenueByCurrency,
      promoCodes: mappedPromos,
      pickerPromoCodes: pickerRows.map(mapPromo),
    };
  },
});

export interface CrmConversionClickEntry {
  clickId: string;
  touchedAtIso: string | null;
}

export interface CrmConversionContextResult {
  partyId: string | null;
  clickId: string | null;
  clickIdKind: AttributionClickIdKind | null;
  clickTouchedAtIso: string | null;
  clicksByKind: Partial<Record<AttributionClickIdKind, CrmConversionClickEntry>>;
  bookingPartyUnverified?: boolean;
}

// System-only cross-module lookup for Ads Conversions API (#13108): resolves the CRM party_id
// (when omitted by an event such as crm.booking.scheduled) and per-kind click IDs (fbclid/gclid/ttclid)
// with accurate click_touched_at timestamps from ludy_crm.attribution_touch without cross-module SQL in modules/ads.
export const crmAttributionConversionContext = defineQuery({
  name: 'crm.attribution.conversion_context',
  input: z.strictObject({
    sourceType: z.enum(['sales_order', 'deal', 'booking']),
    sourceId: zId,
    partyId: zId.nullable().optional(),
    clickIdKind: z.enum(ATTRIBUTION_CLICK_ID_KINDS).nullable().optional(),
  }),
  access: 'system',
  handler: async (ctx, input): Promise<CrmConversionContextResult> => {
    let partyId = input.partyId ?? null;
    if (input.sourceType === 'booking') {
      // Never associate an unverified public booking (matched by unauthenticated email) with an existing contact's
      // conversion consent, hashed PII, or attribution click IDs (#13108).
      const row = await ctx.trx
        .selectFrom('ludy_crm.booking')
        .select(['party_id', 'party_unverified'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.sourceId)
        .executeTakeFirst();
      if (row?.party_unverified) {
        return {
          partyId: null,
          clickId: null,
          clickIdKind: null,
          clickTouchedAtIso: null,
          clicksByKind: {},
          bookingPartyUnverified: true,
        };
      }
      if (!partyId) partyId = row?.party_id ?? null;
    } else if (!partyId) {
      if (input.sourceType === 'sales_order') {
        const row = await ctx.trx
          .selectFrom('ludy_crm.sales_order')
          .select(['party_id'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.sourceId)
          .executeTakeFirst();
        partyId = row?.party_id ?? null;
      } else if (input.sourceType === 'deal') {
        const row = await ctx.trx
          .selectFrom('ludy_crm.deal')
          .select(['party_id'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.sourceId)
          .executeTakeFirst();
        partyId = row?.party_id ?? null;
      }
    }

    const toIso = (val: Date | string | null | undefined): string | null =>
      val instanceof Date ? val.toISOString() : typeof val === 'string' ? val : null;

    const clicksByKind: Partial<Record<AttributionClickIdKind, CrmConversionClickEntry>> = {};
    let newestClick: { clickId: string; clickIdKind: AttributionClickIdKind; touchedAtIso: string | null } | null = null;

    const collectTouches = (
      rows: ReadonlyArray<{
        click_id: string | null;
        click_id_kind: AttributionClickIdKind | null;
        click_touched_at: Date | string | null;
        touched_at: Date | string | null;
      }>,
    ) => {
      for (const row of rows) {
        if (!row.click_id || !row.click_id_kind) continue;
        const touchedAtIso = toIso(row.click_touched_at) ?? toIso(row.touched_at);
        if (!clicksByKind[row.click_id_kind]) {
          clicksByKind[row.click_id_kind] = { clickId: row.click_id, touchedAtIso };
        }
        if (!newestClick) {
          newestClick = { clickId: row.click_id, clickIdKind: row.click_id_kind, touchedAtIso };
        }
      }
    };

    if (input.sourceType === 'deal') {
      const dealTouches = await ctx.trx
        .selectFrom('ludy_crm.attribution_touch')
        .select(['click_id', 'click_id_kind', 'click_touched_at', 'touched_at'])
        .where('org_id', '=', ctx.orgId)
        .where('deal_id', '=', input.sourceId)
        .where('click_id', 'is not', null)
        .orderBy(sql`CASE WHEN touch_role = 'last' THEN 0 ELSE 1 END`)
        .orderBy(sql`COALESCE(click_touched_at, touched_at) DESC`)
        .limit(10)
        .execute();
      collectTouches(dealTouches);
    }
    if (partyId) {
      const partyTouches = await ctx.trx
        .selectFrom('ludy_crm.attribution_touch')
        .select(['click_id', 'click_id_kind', 'click_touched_at', 'touched_at'])
        .where('org_id', '=', ctx.orgId)
        .where('party_id', '=', partyId)
        .where('deal_id', 'is', null)
        .where('click_id', 'is not', null)
        .orderBy(sql`CASE WHEN touch_role = 'last' THEN 0 ELSE 1 END`)
        .orderBy(sql`COALESCE(click_touched_at, touched_at) DESC`)
        .limit(10)
        .execute();
      collectTouches(partyTouches);
    }

    const selected = input.clickIdKind
      ? clicksByKind[input.clickIdKind]
        ? {
            clickId: clicksByKind[input.clickIdKind]!.clickId,
            clickIdKind: input.clickIdKind,
            touchedAtIso: clicksByKind[input.clickIdKind]!.touchedAtIso,
          }
        : null
      : newestClick;

    return {
      partyId,
      clickId: selected?.clickId ?? null,
      clickIdKind: selected?.clickIdKind ?? null,
      clickTouchedAtIso: selected?.touchedAtIso ?? null,
      clicksByKind,
    };
  },
});

export const attributionCommands = [crmAttributionRecord, crmAttributionRecordFromConversation];
export const attributionQueries = [
  crmAttributionReport,
  crmAttributionBriefSource,
  crmAttributionQrCampaigns,
  crmCampaignWorkspaceRoi,
  crmAttributionConversionContext,
];
