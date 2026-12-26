// SPDX-License-Identifier: AGPL-3.0-only
// Offline-to-Online Campaign QR Studio (#12630, Wave H4):
// - Commands (EDITORS, Runtime.execute): social.campaign_qr.create, social.campaign_qr.update, social.campaign_qr.archive
// - Queries (ALL/EDITORS): social.campaign_qr.list, social.campaign_qr.get, social.campaign_qr.targets,
//   social.campaign_qr.attribution_summary, social.campaign_qr.ai_status
// Every QR code binds strictly to an org-owned internal Ludy route (/p/<slug>, /b/<slug>, /-/b/<org>/<slug>,
// or verified feedback route) and never stores external URLs or visitor PII.
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole, SocialCampaignQrPlacement, SocialCampaignQrStatus, SocialCampaignQrTargetKind } from '@ludy/db';
import {
  CAMPAIGN_QR_MAX_ACTIVE,
  buildDeterministicCampaignQrCopy,
  normalizeCampaignQrUtm,
  vietnamToday,
  zCampaignQrArchiveInput,
  zCampaignQrCreateInput,
  zCampaignQrListInput,
  zCampaignQrUpdateInput,
  zId,
  type CampaignQrCurrencyRevenue,
  type CampaignQrDetail,
  type CampaignQrListOutput,
  type CampaignQrSummary,
  type CampaignQrTargetOption,
  type CampaignQrTargetsOutput,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const CODE_LENGTH = 10;

interface CrmEventTypeLite {
  slug: string;
  title: string;
  active: boolean;
}

interface CrmQrCampaignAttribution {
  leads: number;
  deals: number;
  wonDeals: number;
  revenueByCurrency: CampaignQrCurrencyRevenue[];
}

interface CrmQrCampaignAttributionOutput {
  byCampaign: Record<string, CrmQrCampaignAttribution>;
  totals: {
    leads: number;
    wonDeals: number;
    revenueByCurrency: CampaignQrCurrencyRevenue[];
  };
}

export interface CampaignQrAttributionSummaryItem {
  utmCampaign: string;
  name: string;
  placement: SocialCampaignQrPlacement;
  scans: number;
}

export interface CampaignQrAttributionSummaryOutput {
  activeCodes: number;
  totalScans: number;
  byCampaign: CampaignQrAttributionSummaryItem[];
}

function userOf(actor: { type: string; userId?: string }): string {
  if (actor.type !== 'user' || !actor.userId) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng trong tổ chức mới thực hiện được thao tác này');
  }
  return actor.userId;
}

function randomCode(): string {
  const bytes = randomBytes(CODE_LENGTH);
  let out = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    out += CODE_ALPHABET[bytes[i]! % CODE_ALPHABET.length];
  }
  return out;
}

function shiftIsoDay(day: string, deltaDays: number): string {
  const ms = Date.parse(`${day}T00:00:00Z`) + deltaDays * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

function targetPathOf(
  targetKind: SocialCampaignQrTargetKind,
  targetSlug: string,
  orgSlug: string,
  isBioFeedback: boolean,
): string {
  if (targetKind === 'landing_page') return `/p/${targetSlug}`;
  if (targetKind === 'bio_page') return `/b/${targetSlug}`;
  if (targetKind === 'booking_page') return `/-/b/${orgSlug}/${targetSlug}`;
  return isBioFeedback ? `/b/${targetSlug}#inquiry` : `/p/${targetSlug}`;
}

async function loadOrgSlug(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<string> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select('slug')
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  return row?.slug ?? '';
}

async function listActiveCrmEventTypes(
  ctx: Pick<QueryContext, 'installed' | 'query'>,
): Promise<{ crmEnabled: boolean; eventTypes: CrmEventTypeLite[] }> {
  if (!ctx.installed('crm')) return { crmEnabled: false, eventTypes: [] };
  try {
    const res = await ctx.query<CrmEventTypeLite[]>('crm.event_type.list', {});
    if (res.status === 'ok') {
      return {
        crmEnabled: true,
        eventTypes: res.value.filter((item) => item.active),
      };
    }
    return { crmEnabled: false, eventTypes: [] };
  } catch (error: unknown) {
    if (error instanceof DomainError && (error.code === 'MODULE_DISABLED' || error.code === 'APP_DISABLED')) {
      return { crmEnabled: false, eventTypes: [] };
    }
    throw error;
  }
}

const EMPTY_CRM_QR_ATTR: CrmQrCampaignAttributionOutput = {
  byCampaign: {},
  totals: { leads: 0, wonDeals: 0, revenueByCurrency: [] },
};

async function loadCrmQrAttribution(
  ctx: Pick<QueryContext, 'installed' | 'query'>,
  utmCampaigns: readonly string[],
): Promise<CrmQrCampaignAttributionOutput> {
  if (!ctx.installed('crm')) return EMPTY_CRM_QR_ATTR;
  const unique = [...new Set(utmCampaigns.map((u) => u.trim().toLowerCase()).filter(Boolean))];
  if (unique.length === 0) return EMPTY_CRM_QR_ATTR;
  try {
    const res = await ctx.query<CrmQrCampaignAttributionOutput>('crm.attribution.qr_campaigns', {
      utmCampaigns: unique.slice(0, 10_000),
    });
    return res.status === 'ok' ? res.value : EMPTY_CRM_QR_ATTR;
  } catch (error: unknown) {
    if (error instanceof DomainError && (error.code === 'MODULE_DISABLED' || error.code === 'APP_DISABLED')) {
      return EMPTY_CRM_QR_ATTR;
    }
    throw error;
  }
}

async function assertValidTarget(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed' | 'query'>,
  targetKind: SocialCampaignQrTargetKind,
  targetSlug: string,
): Promise<{ isBioFeedback: boolean }> {
  if (targetKind === 'landing_page') {
    const lp = await ctx.trx
      .selectFrom('ludy_social.landing_page')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('slug', '=', targetSlug)
      .where('status', '=', 'published')
      .executeTakeFirst();
    if (!lp) {
      throw new DomainError('CAMPAIGN_QR_TARGET_INVALID', 422, 'Trang đích chưa được xuất bản hoặc không thuộc tổ chức của bạn');
    }
    return { isBioFeedback: false };
  }

  if (targetKind === 'bio_page') {
    const bp = await ctx.trx
      .selectFrom('ludy_social.bio_page')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('slug', '=', targetSlug)
      .where('published', '=', true)
      .executeTakeFirst();
    if (!bp) {
      throw new DomainError('CAMPAIGN_QR_TARGET_INVALID', 422, 'Trang Bio chưa được xuất bản hoặc không thuộc tổ chức của bạn');
    }
    return { isBioFeedback: false };
  }

  if (targetKind === 'booking_page') {
    const { crmEnabled, eventTypes } = await listActiveCrmEventTypes(ctx);
    if (!crmEnabled) {
      throw new DomainError('CAMPAIGN_QR_TARGET_INVALID', 422, 'Cần bật ứng dụng CRM để tạo mã QR trỏ đến trang đặt lịch hẹn');
    }
    const found = eventTypes.some((et) => et.slug === targetSlug && et.active);
    if (!found) {
      throw new DomainError('CAMPAIGN_QR_TARGET_INVALID', 422, 'Loại lịch hẹn đang chọn chưa được bật hoặc không thuộc tổ chức của bạn');
    }
    return { isBioFeedback: false };
  }

  // targetKind === 'feedback': binds strictly to a published org landing page or published inquiry-enabled bio page.
  const lp = await ctx.trx
    .selectFrom('ludy_social.landing_page')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('slug', '=', targetSlug)
    .where('status', '=', 'published')
    .executeTakeFirst();
  if (lp) {
    return { isBioFeedback: false };
  }
  const bp = await ctx.trx
    .selectFrom('ludy_social.bio_page')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('slug', '=', targetSlug)
    .where('published', '=', true)
    .where('inquiry_enabled', '=', true)
    .executeTakeFirst();
  if (bp) {
    return { isBioFeedback: true };
  }
  throw new DomainError('CAMPAIGN_QR_TARGET_INVALID', 422, 'Chọn một trang đích đã xuất bản hoặc trang Bio bật biểu mẫu để nhận góp ý từ mã QR');
}

interface RawCampaignQrRow {
  id: string;
  code: string;
  name: string;
  placement: SocialCampaignQrPlacement;
  target_kind: SocialCampaignQrTargetKind;
  target_slug: string;
  utm_campaign: string;
  affiliate_code: string | null;
  headline: string;
  cta_text: string;
  status: SocialCampaignQrStatus;
  archived_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

function toSummary(
  row: RawCampaignQrRow,
  orgSlug: string,
  bioFeedbackSlugs: ReadonlySet<string>,
  scanTotals: ReadonlyMap<string, { totalScans: number; scans30d: number }>,
  crmAttr: Readonly<Record<string, CrmQrCampaignAttribution>>,
): CampaignQrSummary {
  const scans = scanTotals.get(row.id) ?? { totalScans: 0, scans30d: 0 };
  const attr = crmAttr[row.utm_campaign.toLowerCase()];
  const isBioFeedback = row.target_kind === 'feedback' && bioFeedbackSlugs.has(row.target_slug);
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    placement: row.placement,
    targetKind: row.target_kind,
    targetSlug: row.target_slug,
    targetPath: targetPathOf(row.target_kind, row.target_slug, orgSlug, isBioFeedback),
    publicPath: `/q/${row.code}`,
    utmCampaign: row.utm_campaign,
    affiliateCode: row.affiliate_code ?? null,
    headline: row.headline,
    ctaText: row.cta_text,
    status: row.status,
    archivedAt: row.archived_at ? row.archived_at.toISOString() : null,
    totalScans: scans.totalScans,
    scans30d: scans.scans30d,
    leadsCount: attr?.leads ?? 0,
    wonDealsCount: attr?.wonDeals ?? 0,
    revenueByCurrency: attr?.revenueByCurrency ?? [],
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

async function loadBioFeedbackSlugs(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<Set<string>> {
  const [lpRows, bpRows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_social.landing_page')
      .select('slug')
      .where('org_id', '=', ctx.orgId)
      .where('status', '=', 'published')
      .execute(),
    ctx.trx
      .selectFrom('ludy_social.bio_page')
      .select('slug')
      .where('org_id', '=', ctx.orgId)
      .where('published', '=', true)
      .where('inquiry_enabled', '=', true)
      .execute(),
  ]);
  const lpSet = new Set(lpRows.map((r) => r.slug));
  const bioOnly = new Set<string>();
  for (const bp of bpRows) {
    if (!lpSet.has(bp.slug)) bioOnly.add(bp.slug);
  }
  return bioOnly;
}

async function loadScanTotalsMap(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  qrIds: readonly string[],
  now?: Date,
): Promise<Map<string, { totalScans: number; scans30d: number }>> {
  const out = new Map<string, { totalScans: number; scans30d: number }>();
  if (qrIds.length === 0) return out;
  const today = vietnamToday(now);
  const from30d = shiftIsoDay(today, -29);
  const { rows } = await sql<{ campaign_qr_id: string; total_scans: string; scans_30d: string }>`
    SELECT
      s.campaign_qr_id,
      coalesce(pg_catalog.sum(s.scan_count), 0)::text AS total_scans,
      coalesce(pg_catalog.sum(CASE WHEN s.scan_date >= ${from30d}::date THEN s.scan_count ELSE 0 END), 0)::text AS scans_30d
    FROM ludy_social.campaign_qr_scan_daily s
    WHERE s.org_id = ${ctx.orgId}::uuid
      AND s.campaign_qr_id = ANY(${[...qrIds]}::uuid[])
    GROUP BY s.campaign_qr_id
  `.execute(ctx.trx);
  for (const row of rows) {
    out.set(row.campaign_qr_id, {
      totalScans: Number.parseInt(row.total_scans, 10) || 0,
      scans30d: Number.parseInt(row.scans_30d, 10) || 0,
    });
  }
  return out;
}

export const campaignQrTargets = defineQuery({
  name: 'social.campaign_qr.targets',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<CampaignQrTargetsOutput> => {
    const [orgSlug, landingPages, bioPages, crmBooking] = await Promise.all([
      loadOrgSlug(ctx),
      ctx.trx
        .selectFrom('ludy_social.landing_page')
        .select(['slug', 'title'])
        .where('org_id', '=', ctx.orgId)
        .where('status', '=', 'published')
        .orderBy('updated_at', 'desc')
        .limit(100)
        .execute(),
      ctx.trx
        .selectFrom('ludy_social.bio_page')
        .select(['slug', 'title', 'inquiry_enabled'])
        .where('org_id', '=', ctx.orgId)
        .where('published', '=', true)
        .orderBy('updated_at', 'desc')
        .limit(20)
        .execute(),
      listActiveCrmEventTypes(ctx),
    ]);

    const targets: CampaignQrTargetOption[] = [];
    for (const lp of landingPages) {
      targets.push({
        targetKind: 'landing_page',
        slug: lp.slug,
        title: lp.title,
        path: `/p/${lp.slug}`,
      });
    }
    for (const bp of bioPages) {
      targets.push({
        targetKind: 'bio_page',
        slug: bp.slug,
        title: bp.title,
        path: `/b/${bp.slug}`,
      });
    }
    if (crmBooking.crmEnabled && orgSlug) {
      for (const et of crmBooking.eventTypes) {
        targets.push({
          targetKind: 'booking_page',
          slug: et.slug,
          title: et.title,
          path: `/-/b/${orgSlug}/${et.slug}`,
        });
      }
    }
    // Feedback QR options reuse published landing pages and published inquiry-enabled bio pages cleanly.
    const feedbackSlugs = new Set<string>();
    for (const lp of landingPages) {
      feedbackSlugs.add(lp.slug);
      targets.push({
        targetKind: 'feedback',
        slug: lp.slug,
        title: lp.title,
        path: `/p/${lp.slug}`,
      });
    }
    for (const bp of bioPages) {
      if (bp.inquiry_enabled && !feedbackSlugs.has(bp.slug)) {
        targets.push({
          targetKind: 'feedback',
          slug: bp.slug,
          title: bp.title,
          path: `/b/${bp.slug}#inquiry`,
        });
      }
    }

    return {
      orgSlug,
      crmEnabled: crmBooking.crmEnabled,
      targets,
    };
  },
});

export const campaignQrList = defineQuery({
  name: 'social.campaign_qr.list',
  input: zCampaignQrListInput,
  access: ALL,
  handler: async (ctx, input): Promise<CampaignQrListOutput> => {
    const limit = input.limit ?? 100;
    const offset = input.offset ?? 0;
    let query = ctx.trx
      .selectFrom('ludy_social.campaign_qr')
      .select([
        'id',
        'code',
        'name',
        'placement',
        'target_kind',
        'target_slug',
        'utm_campaign',
        'affiliate_code',
        'headline',
        'cta_text',
        'status',
        'archived_at',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId);

    let countQuery = ctx.trx
      .selectFrom('ludy_social.campaign_qr')
      .select((eb) => eb.fn.countAll<string>().as('cnt'))
      .where('org_id', '=', ctx.orgId);

    let utmQuery = ctx.trx
      .selectFrom('ludy_social.campaign_qr')
      .select('utm_campaign')
      .distinct()
      .where('org_id', '=', ctx.orgId);

    if (input.status) {
      query = query.where('status', '=', input.status);
      countQuery = countQuery.where('status', '=', input.status);
      utmQuery = utmQuery.where('status', '=', input.status);
    }
    if (input.placement) {
      query = query.where('placement', '=', input.placement);
      countQuery = countQuery.where('placement', '=', input.placement);
      utmQuery = utmQuery.where('placement', '=', input.placement);
    }

    const today = vietnamToday();
    const from30d = shiftIsoDay(today, -29);
    const statusFilter = input.status ?? null;
    const placementFilter = input.placement ?? null;

    const [rows, totalRes, activeRes, allUtmRows, allScansRes, orgSlug, bioFeedbackSlugs] = await Promise.all([
      query
        .orderBy('status', 'asc')
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(limit)
        .offset(offset)
        .execute(),
      countQuery.executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_social.campaign_qr')
        .select((eb) => eb.fn.countAll<string>().as('cnt'))
        .where('org_id', '=', ctx.orgId)
        .where('status', '=', 'active')
        .executeTakeFirst(),
      utmQuery.execute(),
      sql<{ total_scans: string; scans_30d: string }>`
        SELECT
          coalesce(pg_catalog.sum(s.scan_count), 0)::text AS total_scans,
          coalesce(pg_catalog.sum(CASE WHEN s.scan_date >= ${from30d}::date THEN s.scan_count ELSE 0 END), 0)::text AS scans_30d
        FROM ludy_social.campaign_qr q
        JOIN ludy_social.campaign_qr_scan_daily s
          ON s.org_id = q.org_id
         AND s.campaign_qr_id = q.id
        WHERE q.org_id = ${ctx.orgId}::uuid
          AND (${statusFilter}::text IS NULL OR q.status = ${statusFilter}::text)
          AND (${placementFilter}::text IS NULL OR q.placement = ${placementFilter}::text)
      `.execute(ctx.trx),
      loadOrgSlug(ctx),
      loadBioFeedbackSlugs(ctx),
    ]);

    const allUtms = allUtmRows.map((r) => r.utm_campaign);
    const [scanTotals, crmAttr] = await Promise.all([
      loadScanTotalsMap(
        ctx,
        rows.map((r) => r.id),
      ),
      loadCrmQrAttribution(ctx, allUtms),
    ]);

    const totalCount = Number.parseInt(totalRes?.cnt ?? '0', 10) || 0;
    return {
      items: rows.map((row) => toSummary(row, orgSlug, bioFeedbackSlugs, scanTotals, crmAttr.byCampaign)),
      activeCount: Number.parseInt(activeRes?.cnt ?? '0', 10) || 0,
      totalCount,
      hasMore: offset + rows.length < totalCount,
      totals: {
        totalScans: Number.parseInt(allScansRes.rows[0]?.total_scans ?? '0', 10) || 0,
        scans30d: Number.parseInt(allScansRes.rows[0]?.scans_30d ?? '0', 10) || 0,
        leads: crmAttr.totals.leads,
        wonDeals: crmAttr.totals.wonDeals,
        revenueByCurrency: crmAttr.totals.revenueByCurrency,
      },
    };
  },
});

export const campaignQrGet = defineQuery({
  name: 'social.campaign_qr.get',
  input: z.strictObject({ id: zId }),
  access: ALL,
  handler: async (ctx, input): Promise<{ item: CampaignQrDetail }> => {
    const row = await ctx.trx
      .selectFrom('ludy_social.campaign_qr')
      .select([
        'id',
        'code',
        'name',
        'placement',
        'target_kind',
        'target_slug',
        'utm_campaign',
        'affiliate_code',
        'headline',
        'cta_text',
        'status',
        'archived_at',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .executeTakeFirst();

    if (!row) {
      throw new DomainError('CAMPAIGN_QR_NOT_FOUND', 404, 'Không tìm thấy mã QR chiến dịch này');
    }

    const today = vietnamToday();
    const from30d = shiftIsoDay(today, -29);
    const [orgSlug, bioFeedbackSlugs, scanTotals, crmAttr, dailyRows] = await Promise.all([
      loadOrgSlug(ctx),
      loadBioFeedbackSlugs(ctx),
      loadScanTotalsMap(ctx, [row.id]),
      loadCrmQrAttribution(ctx, [row.utm_campaign]),
      ctx.trx
        .selectFrom('ludy_social.campaign_qr_scan_daily')
        .select(['scan_date', 'scan_count'])
        .where('org_id', '=', ctx.orgId)
        .where('campaign_qr_id', '=', row.id)
        .where('scan_date', '>=', from30d)
        .orderBy('scan_date', 'asc')
        .execute(),
    ]);

    const summary = toSummary(row, orgSlug, bioFeedbackSlugs, scanTotals, crmAttr.byCampaign);
    return {
      item: {
        ...summary,
        dailyScans: dailyRows.map((d) => ({
          scanDate: d.scan_date,
          scanCount: Number.parseInt(d.scan_count, 10) || 0,
        })),
      },
    };
  },
});

export const campaignQrCreate = defineCommand({
  name: 'social.campaign_qr.create',
  input: zCampaignQrCreateInput,
  risk: 'R2',
  sideEffect: 'external',
  access: EDITORS,
  handler: async (ctx, input): Promise<{ item: CampaignQrSummary }> => {
    const userId = userOf(ctx.actor);
    if (input.affiliateCode !== undefined && input.affiliateCode !== null) {
      if (ctx.role !== 'owner' && ctx.role !== 'admin') {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới được gắn mã CTV vào mã QR chiến dịch');
      }
    }
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_social.campaign_qr:${ctx.orgId}`}, 0))`.execute(ctx.trx);

    const activeRes = await ctx.trx
      .selectFrom('ludy_social.campaign_qr')
      .select((eb) => eb.fn.countAll<string>().as('cnt'))
      .where('org_id', '=', ctx.orgId)
      .where('status', '=', 'active')
      .executeTakeFirst();
    const activeCount = Number.parseInt(activeRes?.cnt ?? '0', 10) || 0;
    if (activeCount >= CAMPAIGN_QR_MAX_ACTIVE) {
      throw new DomainError(
        'CAMPAIGN_QR_LIMIT_REACHED',
        422,
        `Tối đa ${CAMPAIGN_QR_MAX_ACTIVE} mã QR đang hoạt động trong một tổ chức. Hãy lưu trữ mã cũ trước khi tạo thêm`,
      );
    }

    const { isBioFeedback } = await assertValidTarget(ctx, input.targetKind, input.targetSlug);
    const orgSlug = await loadOrgSlug(ctx);
    const defaults = buildDeterministicCampaignQrCopy({
      placement: input.placement,
      targetKind: input.targetKind,
      name: input.name,
      language: 'vi',
    });
    const headline = (input.headline ?? '').trim() || defaults.headline;
    const ctaText = (input.ctaText ?? '').trim() || defaults.ctaText;

    let inserted: RawCampaignQrRow | undefined;
    for (let attempt = 0; attempt < 6; attempt++) {
      const code = randomCode();
      const utmCampaign =
        input.utmCampaign ??
        normalizeCampaignQrUtm(input.name) ??
        normalizeCampaignQrUtm(`qr-${code.toLowerCase()}`) ??
        'qr-campaign';
      inserted = await ctx.trx
        .insertInto('ludy_social.campaign_qr')
        .values({
          org_id: ctx.orgId,
          code,
          name: input.name,
          placement: input.placement,
          target_kind: input.targetKind,
          target_slug: input.targetSlug,
          utm_campaign: utmCampaign,
          affiliate_code: input.affiliateCode ?? null,
          headline,
          cta_text: ctaText,
          status: 'active',
          archived_at: null,
          created_by: userId,
          updated_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .onConflict((oc) => oc.column('code').doNothing())
        .returning([
          'id',
          'code',
          'name',
          'placement',
          'target_kind',
          'target_slug',
          'utm_campaign',
          'affiliate_code',
          'headline',
          'cta_text',
          'status',
          'archived_at',
          'created_at',
          'updated_at',
        ])
        .executeTakeFirst();
      if (inserted) break;
    }
    if (!inserted) {
      throw new DomainError('CAMPAIGN_QR_CODE_CONFLICT', 500, 'Không thể tạo mã QR ngắn duy nhất, vui lòng thử lại');
    }

    ctx.audit({
      id: inserted.id,
      code: inserted.code,
      placement: inserted.placement,
      targetKind: inserted.target_kind,
      targetSlug: inserted.target_slug,
      utmCampaign: inserted.utm_campaign,
    });

    const bioFeedbackSlugs = isBioFeedback ? new Set([inserted.target_slug]) : new Set<string>();
    return {
      item: toSummary(inserted, orgSlug, bioFeedbackSlugs, new Map(), {}),
    };
  },
});

export const campaignQrUpdate = defineCommand({
  name: 'social.campaign_qr.update',
  input: zCampaignQrUpdateInput,
  risk: 'R2',
  sideEffect: 'external',
  access: EDITORS,
  target: (input) => ({ type: 'social.campaign_qr', id: input.id }),
  handler: async (ctx, input): Promise<{ item: CampaignQrSummary }> => {
    const userId = userOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_social.campaign_qr')
      .select([
        'id',
        'code',
        'name',
        'placement',
        'target_kind',
        'target_slug',
        'utm_campaign',
        'affiliate_code',
        'headline',
        'cta_text',
        'status',
        'archived_at',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();

    if (!existing) {
      throw new DomainError('CAMPAIGN_QR_NOT_FOUND', 404, 'Không tìm thấy mã QR chiến dịch này');
    }

    const nextAffiliateCode = input.affiliateCode !== undefined ? input.affiliateCode : existing.affiliate_code;
    if (nextAffiliateCode !== existing.affiliate_code) {
      if (ctx.role !== 'owner' && ctx.role !== 'admin') {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới được thay đổi mã CTV gắn trên mã QR chiến dịch');
      }
      if (ctx.installed('crm')) {
        let linkedPartner: { code: string } | null = null;
        try {
          const res = await ctx.query<{ code: string } | null>('crm.affiliate.partner_by_qr', {
            campaignQrCode: existing.code,
          });
          if (res.status === 'ok') {
            linkedPartner = res.value;
          }
        } catch (error: unknown) {
          if (!(error instanceof DomainError && (error.code === 'MODULE_DISABLED' || error.code === 'APP_DISABLED'))) {
            throw error;
          }
        }
        if (linkedPartner && linkedPartner.code !== nextAffiliateCode) {
          throw new DomainError(
            'CAMPAIGN_QR_AFFILIATE_MISMATCH',
            409,
            `Mã QR này đang gắn với cộng tác viên ${linkedPartner.code}; hãy gỡ liên kết QR trên hồ sơ CTV trước khi đổi mã`,
          );
        }
      }
    }

    const nextTargetKind = input.targetKind ?? existing.target_kind;
    const nextTargetSlug = input.targetSlug ?? existing.target_slug;
    const targetChanged = nextTargetKind !== existing.target_kind || nextTargetSlug !== existing.target_slug;
    if (targetChanged || existing.status === 'active') {
      await assertValidTarget(ctx, nextTargetKind, nextTargetSlug);
    }

    const updated = await ctx.trx
      .updateTable('ludy_social.campaign_qr')
      .set({
        name: input.name ?? existing.name,
        placement: input.placement ?? existing.placement,
        target_kind: nextTargetKind,
        target_slug: nextTargetSlug,
        utm_campaign: input.utmCampaign ?? existing.utm_campaign,
        affiliate_code: input.affiliateCode !== undefined ? input.affiliateCode : existing.affiliate_code,
        headline: input.headline !== undefined ? input.headline.trim() : existing.headline,
        cta_text: input.ctaText !== undefined ? input.ctaText.trim() : existing.cta_text,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning([
        'id',
        'code',
        'name',
        'placement',
        'target_kind',
        'target_slug',
        'utm_campaign',
        'affiliate_code',
        'headline',
        'cta_text',
        'status',
        'archived_at',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    ctx.audit({
      id: updated.id,
      code: updated.code,
      placement: updated.placement,
      targetKind: updated.target_kind,
      targetSlug: updated.target_slug,
      utmCampaign: updated.utm_campaign,
    });

    const [orgSlug, bioFeedbackSlugs, scanTotals, crmAttr] = await Promise.all([
      loadOrgSlug(ctx),
      loadBioFeedbackSlugs(ctx),
      loadScanTotalsMap(ctx, [updated.id], ctx.now),
      loadCrmQrAttribution(ctx, [updated.utm_campaign]),
    ]);
    return {
      item: toSummary(updated, orgSlug, bioFeedbackSlugs, scanTotals, crmAttr.byCampaign),
    };
  },
});

export const campaignQrArchive = defineCommand({
  name: 'social.campaign_qr.archive',
  input: zCampaignQrArchiveInput,
  risk: 'R2',
  sideEffect: 'external',
  access: EDITORS,
  target: (input) => ({ type: 'social.campaign_qr', id: input.id }),
  handler: async (ctx, input): Promise<{ item: CampaignQrSummary }> => {
    const userId = userOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_social.campaign_qr')
      .select([
        'id',
        'code',
        'name',
        'placement',
        'target_kind',
        'target_slug',
        'utm_campaign',
        'affiliate_code',
        'headline',
        'cta_text',
        'status',
        'archived_at',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .executeTakeFirst();

    if (!existing) {
      throw new DomainError('CAMPAIGN_QR_NOT_FOUND', 404, 'Không tìm thấy mã QR chiến dịch này');
    }

    if (!input.archived && existing.status === 'archived') {
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_social.campaign_qr:${ctx.orgId}`}, 0))`.execute(ctx.trx);
      const activeRes = await ctx.trx
        .selectFrom('ludy_social.campaign_qr')
        .select((eb) => eb.fn.countAll<string>().as('cnt'))
        .where('org_id', '=', ctx.orgId)
        .where('status', '=', 'active')
        .executeTakeFirst();
      const activeCount = Number.parseInt(activeRes?.cnt ?? '0', 10) || 0;
      if (activeCount >= CAMPAIGN_QR_MAX_ACTIVE) {
        throw new DomainError(
          'CAMPAIGN_QR_LIMIT_REACHED',
          422,
          `Tối đa ${CAMPAIGN_QR_MAX_ACTIVE} mã QR đang hoạt động trong một tổ chức`,
        );
      }
      await assertValidTarget(ctx, existing.target_kind, existing.target_slug);
    }

    const updated = await ctx.trx
      .updateTable('ludy_social.campaign_qr')
      .set({
        status: input.archived ? 'archived' : 'active',
        archived_at: input.archived ? ctx.now : null,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning([
        'id',
        'code',
        'name',
        'placement',
        'target_kind',
        'target_slug',
        'utm_campaign',
        'affiliate_code',
        'headline',
        'cta_text',
        'status',
        'archived_at',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    ctx.audit({
      id: updated.id,
      code: updated.code,
      archived: input.archived,
    });

    const [orgSlug, bioFeedbackSlugs, scanTotals, crmAttr] = await Promise.all([
      loadOrgSlug(ctx),
      loadBioFeedbackSlugs(ctx),
      loadScanTotalsMap(ctx, [updated.id], ctx.now),
      loadCrmQrAttribution(ctx, [updated.utm_campaign]),
    ]);
    return {
      item: toSummary(updated, orgSlug, bioFeedbackSlugs, scanTotals, crmAttr.byCampaign),
    };
  },
});

export const campaignQrAttributionSummary = defineQuery({
  name: 'social.campaign_qr.attribution_summary',
  input: z.strictObject({
    fromDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    toDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  }),
  access: ALL,
  handler: async (ctx, input): Promise<CampaignQrAttributionSummaryOutput> => {
    const [activeRes, totalScansRes, scanRes] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_social.campaign_qr')
        .select((eb) => eb.fn.countAll<string>().as('cnt'))
        .where('org_id', '=', ctx.orgId)
        .where('status', '=', 'active')
        .executeTakeFirst(),
      sql<{ total_scans: string }>`
        SELECT coalesce(pg_catalog.sum(s.scan_count), 0)::text AS total_scans
        FROM ludy_social.campaign_qr_scan_daily s
        WHERE s.org_id = ${ctx.orgId}::uuid
          AND s.scan_date >= ${input.fromDay}::date
          AND s.scan_date <= ${input.toDay}::date
      `.execute(ctx.trx),
      sql<{
        utm_campaign: string;
        name: string;
        placement: SocialCampaignQrPlacement;
        scans: string;
      }>`
        SELECT
          q.utm_campaign,
          (pg_catalog.array_agg(q.name ORDER BY q.created_at DESC, q.id DESC))[1] AS name,
          (pg_catalog.array_agg(q.placement ORDER BY q.created_at DESC, q.id DESC))[1] AS placement,
          coalesce(pg_catalog.sum(s.scan_count), 0)::text AS scans
        FROM ludy_social.campaign_qr q
        LEFT JOIN ludy_social.campaign_qr_scan_daily s
          ON s.org_id = q.org_id
         AND s.campaign_qr_id = q.id
         AND s.scan_date >= ${input.fromDay}::date
         AND s.scan_date <= ${input.toDay}::date
        WHERE q.org_id = ${ctx.orgId}::uuid
        GROUP BY q.utm_campaign
        ORDER BY coalesce(pg_catalog.sum(s.scan_count), 0) DESC, q.utm_campaign ASC
      `.execute(ctx.trx),
    ]);

    const totalScans = Number.parseInt(totalScansRes.rows[0]?.total_scans ?? '0', 10) || 0;
    const byCampaign: CampaignQrAttributionSummaryItem[] = [];
    for (const row of scanRes.rows) {
      const scans = Number.parseInt(row.scans, 10) || 0;
      byCampaign.push({
        utmCampaign: row.utm_campaign,
        name: row.name,
        placement: row.placement,
        scans,
      });
    }

    return {
      activeCodes: Number.parseInt(activeRes?.cnt ?? '0', 10) || 0,
      totalScans,
      byCampaign,
    };
  },
});

export const campaignQrAiStatus = defineQuery({
  name: 'social.campaign_qr.ai_status',
  input: z.strictObject({}),
  access: EDITORS,
  handler: async (
    ctx,
  ): Promise<{
    aiStopped: boolean;
    aiBudgetSpent: boolean;
    brandVoice: { description: string; useWords: string[]; avoidWords: string[] } | null;
  }> => {
    const aiGateRes = await sql<{ ai_stopped: boolean; budget_spent: boolean }>`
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
        ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'social', NULL::uuid) AS budget_spent
    `.execute(ctx.trx);
    const gate = aiGateRes.rows[0];
    const voice = await ctx.trx
      .selectFrom('ludy_social.brand_voice')
      .select(['description', 'use_words', 'avoid_words'])
      .where('org_id', '=', ctx.orgId)
      .where('channel_connection_id', 'is', null)
      .orderBy('updated_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    return {
      aiStopped: gate?.ai_stopped === true,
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

export const campaignQrGetByCode = defineQuery({
  name: 'social.campaign_qr.get_by_code',
  input: z.strictObject({ code: z.string().trim().min(1).max(32) }),
  access: ALL,
  handler: async (
    ctx,
    input,
  ): Promise<{ id: string; code: string; affiliateCode: string | null; status: string } | null> => {
    const row = await ctx.trx
      .selectFrom('ludy_social.campaign_qr')
      .select(['id', 'code', 'affiliate_code', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('code', '=', input.code)
      .executeTakeFirst();
    if (!row) return null;
    return {
      id: row.id,
      code: row.code,
      affiliateCode: row.affiliate_code,
      status: row.status,
    };
  },
});

export const campaignQrCommands = [campaignQrCreate, campaignQrUpdate, campaignQrArchive];
export const campaignQrQueries = [
  campaignQrTargets,
  campaignQrList,
  campaignQrGet,
  campaignQrGetByCode,
  campaignQrAttributionSummary,
  campaignQrAiStatus,
];
