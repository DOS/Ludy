// SPDX-License-Identifier: AGPL-3.0-only
// AI Creative Asset Studio commands and queries (Wave K2, issue #13207):
// - One write path: every state change runs through Runtime.execute().
// - Async AI or deterministic template requests emit `ads.creative.generate_queued` (ids only),
//   processed by the ads-creative worker outside any DB transaction.
// - Members can also save creative assets directly from org media library files (source = 'social'),
//   edit copy/status, or archive assets without ever touching accounting or eSign files.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  ADS_CALLS_TO_ACTION,
  ADS_CREATIVE_ASPECT_RATIOS,
  ADS_CREATIVE_LIMITS,
  ADS_CREATIVE_ORIGINS,
  ADS_PLAN_LIMITS,
  zAdsCreativeCopyVariant,
  zAdsCreativeGenerateRequest,
  zAdsCreativeSaveInput,
  zId,
  type AdsCreativeAssetView,
  type AdsCreativeCopyVariant,
  type AdsCreativeGenerateAsked,
  type AdsCreativeMediaItem,
  type AdsCreativeRequestSource,
  type AdsCreativeRequestView,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { loadAdStyleForOrg } from './style-profile.ts';

const DRAFTERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const CREATIVE_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
type Db = Pick<CommandContext, 'trx' | 'orgId'>;

export const ADS_CREATIVE_GENERATE_QUEUED = 'ads.creative.generate_queued';

const assetMissing = () => new DomainError('ADS_CREATIVE_NOT_FOUND', 404, 'Không tìm thấy tài sản sáng tạo này');
const assetArchived = () => new DomainError('ADS_CREATIVE_ARCHIVED', 409, 'Tài sản sáng tạo này đã được lưu trữ, không sửa được nữa');
const fileInvalid = () => new DomainError('ADS_CREATIVE_FILE_INVALID', 422, 'Tệp hình ảnh không thuộc thư viện media của tổ chức này');

const requireSystem = (ctx: Pick<CommandContext, 'actor'>) => {
  if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới được thực hiện thao tác này');
};

function parseCopyVariants(raw: unknown): AdsCreativeCopyVariant[] {
  const parsed = z.array(zAdsCreativeCopyVariant).max(ADS_CREATIVE_LIMITS.variantsMax).safeParse(raw);
  return parsed.success ? parsed.data : [];
}

function assetSelect(db: Db['trx']) {
  return db
    .selectFrom('ludy_ads.ad_creative_asset as a')
    .innerJoin('ludy_kernel.file as f', (j) => j.onRef('f.org_id', '=', 'a.org_id').onRef('f.id', '=', 'a.file_id'))
    .select([
      'a.id',
      'a.file_id',
      'a.aspect_ratio',
      'a.headline',
      'a.primary_text',
      'a.cta',
      'a.copy_variants',
      'a.prompt_summary',
      'a.origin',
      'a.status',
      'a.style_profile_id',
      'a.created_by',
      'a.created_at',
      'a.updated_at',
      'f.filename',
      'f.content_type',
      'f.image_width',
      'f.image_height',
    ]);
}

type AssetRow = Awaited<ReturnType<ReturnType<typeof assetSelect>['execute']>>[number];

function assetViewOf(row: AssetRow): AdsCreativeAssetView {
  return {
    id: row.id,
    fileId: row.file_id,
    filename: row.filename,
    contentType: row.content_type,
    imageWidth: row.image_width,
    imageHeight: row.image_height,
    aspectRatio: row.aspect_ratio as AdsCreativeAssetView['aspectRatio'],
    headline: row.headline,
    primaryText: row.primary_text,
    cta: row.cta as AdsCreativeAssetView['cta'],
    copyVariants: parseCopyVariants(row.copy_variants),
    promptSummary: row.prompt_summary,
    origin: row.origin as AdsCreativeAssetView['origin'],
    status: row.status as AdsCreativeAssetView['status'],
    styleProfileId: row.style_profile_id,
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function requestViewOf(row: {
  id: string;
  objective: string;
  aspect_ratio: string;
  mode: string;
  brief: string;
  source_post_id: string | null;
  style_profile_id: string | null;
  state: string;
  code: string | null;
  asset_id: string | null;
  requested_at: Date;
  settled_at: Date | null;
}): AdsCreativeRequestView {
  return {
    id: row.id,
    objective: row.objective as AdsCreativeRequestView['objective'],
    aspectRatio: row.aspect_ratio as AdsCreativeRequestView['aspectRatio'],
    mode: row.mode as AdsCreativeRequestView['mode'],
    brief: row.brief,
    sourcePostId: row.source_post_id,
    styleProfileId: row.style_profile_id,
    state: row.state as AdsCreativeRequestView['state'],
    code: row.code,
    assetId: row.asset_id,
    requestedAt: row.requested_at.toISOString(),
    settledAt: row.settled_at ? row.settled_at.toISOString() : null,
  };
}

async function verifyOrgSocialImageFile(ctx: Db, fileId: string): Promise<void> {
  const file = await ctx.trx
    .selectFrom('ludy_kernel.file')
    .select(['id', 'content_type'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', fileId)
    .where('source', '=', 'social')
    .where('content_type', 'in', [...CREATIVE_IMAGE_TYPES])
    .where('original_deleted_at', 'is', null)
    .executeTakeFirst();
  if (!file) {
    throw fileInvalid();
  }
}

async function verifyOrgStyleProfile(ctx: Db, styleProfileId: string): Promise<void> {
  const found = await ctx.trx
    .selectFrom('ludy_ads.ad_style_profile')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', styleProfileId)
    .executeTakeFirst();
  if (!found) {
    throw new DomainError('ADS_STYLE_PROFILE_NOT_FOUND', 422, 'Hồ sơ phong cách quảng cáo không thuộc tổ chức này');
  }
}

/**
 * R2 external command: queues an async creative generation request (AI or deterministic template fallback).
 * Emits `ads.creative.generate_queued` with ids only; the worker generates outside DB transactions.
 */
export const adsCreativeGenerateRequest = defineCommand({
  name: 'ads.creative.generate_request',
  input: zAdsCreativeGenerateRequest,
  risk: 'R2',
  sideEffect: 'external',
  access: DRAFTERS,
  handler: async (ctx, input): Promise<AdsCreativeGenerateAsked> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới yêu cầu tạo nội dung sáng tạo được');
    }
    const userId = ctx.actor.userId;
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy.ads.creative_request:${ctx.orgId}:${userId}`}, 0))`.execute(ctx.trx);
    const waiting = await ctx.trx
      .selectFrom('ludy_ads.ad_creative_request')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('requested_by', '=', userId)
      .where('state', '=', 'requested')
      .executeTakeFirst();
    if (waiting) {
      throw new DomainError('ADS_CREATIVE_REQUEST_OPEN', 409, 'Bạn đang có một yêu cầu tạo sáng tạo chờ xử lý; hãy đợi xong rồi thử tiếp');
    }
    const styleRow = await ctx.trx
      .selectFrom('ludy_ads.ad_style_profile')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();

    const inserted = await ctx.trx
      .insertInto('ludy_ads.ad_creative_request')
      .values({
        org_id: ctx.orgId,
        objective: input.objective,
        aspect_ratio: input.aspectRatio,
        mode: input.mode,
        brief: input.brief,
        source_post_id: input.sourcePostId ?? null,
        style_profile_id: styleRow?.id ?? null,
        requested_by: userId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    await ctx.emit(ADS_CREATIVE_GENERATE_QUEUED, { requestId: inserted.id });
    ctx.audit({
      requestId: inserted.id,
      objective: input.objective,
      aspectRatio: input.aspectRatio,
      mode: input.mode,
      briefLength: input.brief.length,
    });
    return { requestId: inserted.id, state: 'requested' };
  },
});

/**
 * R1 command: creates a creative asset from an org media library image or updates copy/status on an existing asset.
 */
export const adsCreativeSave = defineCommand({
  name: 'ads.creative.save',
  input: zAdsCreativeSaveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: DRAFTERS,
  target: (input) => (input.assetId ? { type: 'ads.ad_creative_asset', id: input.assetId } : null),
  handler: async (ctx, input): Promise<AdsCreativeAssetView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới lưu được tài sản sáng tạo');
    }
    const userId = ctx.actor.userId;
    if (input.styleProfileId) {
      await verifyOrgStyleProfile(ctx, input.styleProfileId.toLowerCase());
    }
    const defaultVariants: AdsCreativeCopyVariant[] =
      input.copyVariants && input.copyVariants.length > 0
        ? input.copyVariants
        : [{ headline: input.headline, primaryText: input.primaryText, callToAction: input.cta }];

    let assetId = input.assetId?.toLowerCase();
    let finalStatus: string = input.status ?? 'draft';
    if (assetId) {
      const existing = await ctx.trx
        .selectFrom('ludy_ads.ad_creative_asset')
        .select(['id', 'status', 'origin'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', assetId)
        .forUpdate()
        .executeTakeFirst();
      if (!existing) throw assetMissing();
      if (existing.origin === 'upload' && (await isChannelRestrictedMember(ctx))) {
        throw new DomainError('MEDIA_NOT_ALLOWED', 403, 'Ảnh này chỉ thuộc riêng một kênh bạn không được dùng', { assetId, reason: 'channel' });
      }
      if (existing.status === 'archived') throw assetArchived();
      finalStatus = input.status ?? existing.status;
      await ctx.trx
        .updateTable('ludy_ads.ad_creative_asset')
        .set({
          headline: input.headline,
          primary_text: input.primaryText,
          cta: input.cta,
          copy_variants: JSON.stringify(defaultVariants),
          ...(input.promptSummary !== undefined ? { prompt_summary: input.promptSummary } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.styleProfileId !== undefined ? { style_profile_id: input.styleProfileId ? input.styleProfileId.toLowerCase() : null } : {}),
          updated_by: userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', assetId)
        .execute();
    } else {
      if (!input.fileId || !input.aspectRatio) {
        throw new DomainError('ADS_CREATIVE_REQUIRED', 422, 'Cần chọn hình ảnh từ thư viện media và tỷ lệ khung hình');
      }
      const fileId = input.fileId.toLowerCase();
      await verifyOrgSocialImageFile(ctx, fileId);
      if (await isChannelRestrictedMember(ctx)) {
        // Channel-restricted members cannot bind Social upload files into org-wide creative assets because
        // upload-origin assets are not channel-scoped; they can generate ai/template creatives via Creative Studio.
        throw new DomainError('MEDIA_NOT_ALLOWED', 403, 'Ảnh này chỉ thuộc riêng một kênh bạn không được dùng', { fileId, reason: 'channel' });
      }
      // System worker (ads.creative.request_record) is the sole writer of ai/template origins; manual library saves are always 'upload'.
      const origin = 'upload' as const;
      const inserted = await ctx.trx
        .insertInto('ludy_ads.ad_creative_asset')
        .values({
          org_id: ctx.orgId,
          file_id: fileId,
          aspect_ratio: input.aspectRatio,
          headline: input.headline,
          primary_text: input.primaryText,
          cta: input.cta,
          copy_variants: JSON.stringify(defaultVariants),
          prompt_summary: input.promptSummary ?? '',
          origin,
          status: input.status ?? 'draft',
          style_profile_id: input.styleProfileId ? input.styleProfileId.toLowerCase() : null,
          created_by: userId,
          updated_by: userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      assetId = inserted.id;
    }

    ctx.audit({ assetId, action: input.assetId ? 'update' : 'create', status: finalStatus });
    const row = await assetSelect(ctx.trx).where('a.org_id', '=', ctx.orgId).where('a.id', '=', assetId).executeTakeFirst();
    if (!row) throw assetMissing();
    return assetViewOf(row);
  },
});

/**
 * R1 command: archives a creative asset so it is no longer offered for new ad variants.
 */
export const adsCreativeArchive = defineCommand({
  name: 'ads.creative.archive',
  input: z.strictObject({ assetId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: DRAFTERS,
  target: (input) => ({ type: 'ads.ad_creative_asset', id: input.assetId }),
  handler: async (ctx, input): Promise<{ assetId: string; status: 'archived' }> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới lưu trữ được tài sản sáng tạo');
    }
    const assetId = input.assetId.toLowerCase();
    const existing = await ctx.trx
      .selectFrom('ludy_ads.ad_creative_asset')
      .select(['id', 'status', 'origin'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', assetId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw assetMissing();
    if (existing.origin === 'upload' && (await isChannelRestrictedMember(ctx))) {
      throw new DomainError('MEDIA_NOT_ALLOWED', 403, 'Ảnh này chỉ thuộc riêng một kênh bạn không được dùng', { assetId, reason: 'channel' });
    }
    if (existing.status !== 'archived') {
      await ctx.trx
        .updateTable('ludy_ads.ad_creative_asset')
        .set({ status: 'archived', updated_by: ctx.actor.userId, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', assetId)
        .execute();
    }
    ctx.audit({ assetId, status: 'archived' });
    return { assetId, status: 'archived' };
  },
});

const zAdsCreativeRequestRecord = z.discriminatedUnion('outcome', [
  z.strictObject({
    requestId: zId,
    outcome: z.literal('written'),
    fileId: zId,
    aspectRatio: z.enum(ADS_CREATIVE_ASPECT_RATIOS),
    headline: z.string().trim().min(1).max(ADS_PLAN_LIMITS.headlineMax),
    primaryText: z.string().trim().min(1).max(ADS_PLAN_LIMITS.primaryTextMax),
    cta: z.enum(ADS_CALLS_TO_ACTION),
    copyVariants: z.array(zAdsCreativeCopyVariant).min(1).max(ADS_CREATIVE_LIMITS.variantsMax),
    promptSummary: z.string().trim().max(ADS_CREATIVE_LIMITS.promptSummaryMax),
    origin: z.enum(ADS_CREATIVE_ORIGINS),
    styleProfileId: zId.nullable().optional(),
  }),
  z.strictObject({
    requestId: zId,
    outcome: z.literal('none'),
    code: z.string().regex(/^[A-Z][A-Z0-9_]{1,39}$/),
  }),
]);

/**
 * System-only command called by the ads-creative worker to persist a validated creative asset
 * or settle a waiting request with a deterministic refusal/error code.
 */
export const adsCreativeRequestRecord = defineCommand({
  name: 'ads.creative.request_record',
  input: zAdsCreativeRequestRecord,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'ads.ad_creative_request', id: input.requestId }),
  handler: async (ctx, input): Promise<{ recorded: boolean; assetId: string | null }> => {
    requireSystem(ctx);
    const requestId = input.requestId.toLowerCase();
    const request = await ctx.trx
      .selectFrom('ludy_ads.ad_creative_request')
      .select(['id', 'state', 'requested_by', 'style_profile_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', requestId)
      .forUpdate()
      .executeTakeFirst();
    if (!request || request.state !== 'requested') {
      return { recorded: false, assetId: null };
    }

    if (input.outcome === 'none') {
      await ctx.trx
        .updateTable('ludy_ads.ad_creative_request')
        .set({ state: 'none', code: input.code })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', requestId)
        .execute();
      ctx.audit({ requestId, outcome: 'none', code: input.code });
      return { recorded: true, assetId: null };
    }

    const fileId = input.fileId.toLowerCase();
    await verifyOrgSocialImageFile(ctx, fileId);
    const inserted = await ctx.trx
      .insertInto('ludy_ads.ad_creative_asset')
      .values({
        org_id: ctx.orgId,
        file_id: fileId,
        aspect_ratio: input.aspectRatio,
        headline: input.headline,
        primary_text: input.primaryText,
        cta: input.cta,
        copy_variants: JSON.stringify(input.copyVariants),
        prompt_summary: input.promptSummary,
        origin: input.origin,
        status: 'draft',
        // Read style_profile_id inside this transaction (ON DELETE SET NULL on ad_creative_request prevents stale FK failures).
        style_profile_id: request.style_profile_id,
        created_by: request.requested_by,
        updated_by: request.requested_by,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    await ctx.trx
      .updateTable('ludy_ads.ad_creative_request')
      .set({ state: 'written', asset_id: inserted.id })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', requestId)
      .execute();

    ctx.audit({ requestId, outcome: 'written', assetId: inserted.id, origin: input.origin });
    return { recorded: true, assetId: inserted.id };
  },
});

export const adsCreativeList = defineQuery({
  name: 'ads.creative.list',
  input: z.strictObject({ includeArchived: z.boolean().optional(), limit: z.number().int().min(1).max(100).optional() }),
  access: DRAFTERS,
  handler: async (ctx: QueryContext, input): Promise<AdsCreativeAssetView[]> => {
    let q = assetSelect(ctx.trx).where('a.org_id', '=', ctx.orgId);
    if (!input.includeArchived) {
      q = q.where('a.status', '<>', 'archived');
    }
    if (await isChannelRestrictedMember(ctx)) {
      // Never expose upload-origin assets (backed by Social files that may belong to another channel) to channel-restricted members.
      q = q.where('a.origin', 'in', ['ai', 'template']);
    }
    const rows = await q.orderBy('a.created_at', 'desc').orderBy('a.id').limit(input.limit ?? 100).execute();
    return rows.map(assetViewOf);
  },
});

export const adsCreativeRequests = defineQuery({
  name: 'ads.creative.requests',
  input: z.strictObject({ limit: z.number().int().min(1).max(50).optional() }),
  access: DRAFTERS,
  handler: async (ctx: QueryContext, input): Promise<AdsCreativeRequestView[]> => {
    if (ctx.actor.type !== 'user') return [];
    const rows = await ctx.trx
      .selectFrom('ludy_ads.ad_creative_request')
      .select([
        'id',
        'objective',
        'aspect_ratio',
        'mode',
        'brief',
        'source_post_id',
        'style_profile_id',
        'state',
        'code',
        'asset_id',
        'requested_at',
        'settled_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('requested_by', '=', ctx.actor.userId)
      .orderBy('requested_at', 'desc')
      .orderBy('id')
      .limit(input.limit ?? 20)
      .execute();
    return rows.map(requestViewOf);
  },
});

async function isChannelRestrictedMember(ctx: Pick<QueryContext, 'trx' | 'orgId' | 'actor' | 'role'>): Promise<boolean> {
  if (ctx.actor.type !== 'user') return false;
  if (ctx.role === 'owner' || ctx.role === 'admin') return false;
  const row = await ctx.trx
    .selectFrom('ludy_kernel.channel_access')
    .select('channel_connection_id')
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', ctx.actor.userId)
    .limit(1)
    .executeTakeFirst();
  return Boolean(row);
}

export const adsCreativeMediaLibrary = defineQuery({
  name: 'ads.creative.media_library',
  input: z.strictObject({
    limit: z.number().int().min(1).max(100).optional(),
    fileIds: z.array(zId).min(1).max(20).optional(),
    verifyAccess: z.boolean().optional(),
  }),
  access: DRAFTERS,
  handler: async (ctx: QueryContext, input): Promise<AdsCreativeMediaItem[]> => {
    const channelRestricted = await isChannelRestrictedMember(ctx);
    if (input.verifyAccess) {
      if (!channelRestricted || !input.fileIds || input.fileIds.length === 0) return [];
      const ids = [...new Set(input.fileIds.map((id) => id.toLowerCase()))];
      const blocked = await ctx.trx
        .selectFrom('ludy_kernel.file as f')
        .select('f.id')
        .where('f.org_id', '=', ctx.orgId)
        .where('f.id', 'in', ids)
        .where('f.source', '=', 'social')
        .where('f.original_deleted_at', 'is', null)
        .where(
          sql<boolean>`NOT EXISTS (
            SELECT 1 FROM ludy_ads.ad_creative_asset a
            WHERE a.org_id = f.org_id
              AND a.file_id = f.id
              AND a.origin IN ('ai', 'template')
              AND a.status <> 'archived'
          )`,
        )
        .orderBy('f.id')
        .executeTakeFirst();
      if (blocked) {
        throw new DomainError('MEDIA_NOT_ALLOWED', 403, 'Ảnh này chỉ thuộc riêng một kênh bạn không được dùng', {
          fileId: blocked.id,
          reason: 'channel',
        });
      }
      return [];
    }

    let q = ctx.trx
      .selectFrom('ludy_kernel.file as f')
      .select(['f.id', 'f.filename', 'f.content_type', 'f.size_bytes', 'f.image_width', 'f.image_height', 'f.created_at'])
      .where('f.org_id', '=', ctx.orgId)
      .where('f.source', '=', 'social')
      .where('f.content_type', 'in', [...CREATIVE_IMAGE_TYPES])
      .where('f.original_deleted_at', 'is', null);
    if (input.fileIds && input.fileIds.length > 0) {
      q = q.where('f.id', 'in', [...new Set(input.fileIds.map((id) => id.toLowerCase()))]);
    }
    if (channelRestricted) {
      // Fail closed when Social is off/uninstalled: channel-restricted members only see Ads-generated visuals,
      // never unverified Social uploads that could belong to a channel outside their scope.
      q = q.where(
        sql<boolean>`EXISTS (
          SELECT 1 FROM ludy_ads.ad_creative_asset a
          WHERE a.org_id = f.org_id
            AND a.file_id = f.id
            AND a.origin IN ('ai', 'template')
            AND a.status <> 'archived'
        )`,
      );
    }
    const rows = await q
      .orderBy('f.created_at', 'desc')
      .orderBy('f.id')
      .limit(input.limit ?? 50)
      .execute();
    return rows.map((row) => ({
      fileId: row.id,
      filename: row.filename,
      contentType: row.content_type,
      sizeBytes: Number(row.size_bytes),
      imageWidth: row.image_width,
      imageHeight: row.image_height,
      createdAt: row.created_at.toISOString(),
    }));
  },
});

export const adsCreativeRequestSource = defineQuery({
  name: 'ads.creative.request_source',
  input: z.strictObject({ requestId: zId }),
  access: 'system',
  handler: async (ctx: QueryContext, input): Promise<AdsCreativeRequestSource | null> => {
    requireSystem(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_ads.ad_creative_request')
      .select(['id', 'objective', 'aspect_ratio', 'mode', 'brief', 'source_post_id', 'style_profile_id', 'requested_by', 'state'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId.toLowerCase())
      .executeTakeFirst();
    if (!row || row.state !== 'requested') return null;

    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select('name')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const adStyle = await loadAdStyleForOrg(ctx.trx, ctx.orgId);

    return {
      requestId: row.id,
      orgId: ctx.orgId,
      orgName: tenant?.name ?? '',
      requestedBy: row.requested_by,
      objective: row.objective as AdsCreativeRequestSource['objective'],
      aspectRatio: row.aspect_ratio as AdsCreativeRequestSource['aspectRatio'],
      mode: row.mode as AdsCreativeRequestSource['mode'],
      brief: row.brief,
      sourcePostId: row.source_post_id,
      styleProfileId: row.style_profile_id,
      adStyle,
    };
  },
});

export const creativeCommands = [
  adsCreativeGenerateRequest,
  adsCreativeSave,
  adsCreativeArchive,
  adsCreativeRequestRecord,
];

export const creativeQueries = [
  adsCreativeList,
  adsCreativeRequests,
  adsCreativeMediaLibrary,
  adsCreativeRequestSource,
];
