// SPDX-License-Identifier: AGPL-3.0-only
// BYO social listening & review webhook/MCP connector commands and queries (#9894).
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  SOCIAL_LISTENING_INGEST_CHANNELS,
  SOCIAL_LISTENING_ITEM_KINDS,
  SOCIAL_LISTENING_ITEM_STATUSES,
  SOCIAL_LISTENING_MAX_KEYWORDS,
  SOCIAL_LISTENING_MAX_SOURCES_PER_ORG,
  SOCIAL_LISTENING_SENTIMENTS,
  SOCIAL_LISTENING_SOURCE_KINDS,
  SOCIAL_LISTENING_TRIAGE_SOURCES,
  zId,
  zSocialListeningItemTriageInput,
  zSocialListeningItemsListInput,
  zSocialListeningItemsTrendsInput,
  zSocialListeningSourceUpdateInput,
  zSocialListeningWeeklyDigestInput,
  zSocialMcpListeningIngestInput,
  type SocialListeningItem,
  type SocialListeningItemsSummary,
  type SocialListeningItemsTrends,
  type SocialListeningSource,
  type SocialListeningTrendBucket,
  type SocialListeningTrendCounts,
  type SocialListeningTrendRange,
  type SocialListeningWeeklyDigest,
  type SocialMcpListeningIngestOutput,
} from '@ludy/kernel-contract';
import type {
  MemberRole,
  SocialListeningActorOrigin,
  SocialListeningIngestChannel,
  SocialListeningItemKind,
  SocialListeningItemStatus,
  SocialListeningSentiment,
  SocialListeningSourceKind,
  SocialListeningTriageSource,
} from '@ludy/db';
import { DomainError, defineCommand, defineQuery, requireMcpGrant, type CommandContext } from '@ludy/kernel-runtime';
import { classifyListeningItem, isListeningSpike, sanitizeListeningUrl } from './domain/listening.ts';
import {
  LISTENING_DIGEST_TOP_KEYWORDS,
  LISTENING_DIGEST_TOP_PLATFORMS,
  LISTENING_DIGEST_TOP_URGENT,
  computeListeningWeeklyDigest,
} from './domain/listening-digest.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MEMBERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];

const LIST_DEFAULT_LIMIT = 30;
const LIST_MAX_LIMIT = 100;

const zKeyword = z.string().trim().min(2).max(80);
const zHttpUrl = z.url({ protocol: /^https?$/ }).max(2000);
const zSealedSecret = z.strictObject({
  keyId: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/),
  envelopeBase64: z.string().min(1).max(16_384),
});

function requireUser(ctx: Pick<CommandContext, 'actor'>): string {
  if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  return ctx.actor.userId;
}

function dedupeKeywords(values: readonly string[] | undefined): string[] {
  if (!values) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= SOCIAL_LISTENING_MAX_KEYWORDS) break;
  }
  return out;
}

function escapeLike(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

function mapSource(row: {
  id: string;
  kind: SocialListeningSourceKind;
  name: string;
  secret_hint: string | null;
  feed_url: string | null;
  connection_ids: string[];
  keywords: string[];
  negative_keywords: string[];
  spike_threshold: number;
  enabled: boolean;
  paused: boolean;
  failures: number;
  last_event_at: Date | null;
  last_checked_at: Date | null;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
}): SocialListeningSource {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    secretHint: row.secret_hint,
    feedUrl: row.feed_url,
    connectionIds: row.connection_ids ?? [],
    keywords: row.keywords ?? [],
    negativeKeywords: row.negative_keywords ?? [],
    spikeThreshold: row.spike_threshold,
    enabled: row.enabled,
    paused: row.paused,
    failures: row.failures,
    lastEventAt: row.last_event_at ? row.last_event_at.toISOString() : null,
    lastCheckedAt: row.last_checked_at ? row.last_checked_at.toISOString() : null,
    lastError: row.last_error,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function mapItem(row: {
  id: string;
  source_id: string | null;
  ingest_channel: SocialListeningIngestChannel;
  source_label: string;
  external_id: string;
  platform: string;
  item_kind: SocialListeningItemKind;
  author_name: string | null;
  author_handle: string | null;
  title: string | null;
  body: string;
  external_url: string | null;
  rating: number | null;
  published_at: Date;
  sentiment: SocialListeningSentiment;
  triage_source: SocialListeningTriageSource;
  matched_keywords: string[];
  ai_reason: string | null;
  ai_reply_draft: string | null;
  ai_suggest_crm_followup: boolean;
  ai_triaged_at: Date | null;
  status: SocialListeningItemStatus;
  triage_note: string | null;
  decided_by: string | null;
  decided_at: Date | null;
  conversation_id: string | null;
  party_id: string | null;
  task_id: string | null;
  tainted: boolean;
  actor_origin: SocialListeningActorOrigin;
  created_at: Date;
  updated_at: Date;
}): SocialListeningItem {
  return {
    id: row.id,
    sourceId: row.source_id,
    ingestChannel: row.ingest_channel,
    sourceLabel: row.source_label,
    externalId: row.external_id,
    platform: row.platform,
    itemKind: row.item_kind,
    authorName: row.author_name,
    authorHandle: row.author_handle,
    title: row.title,
    body: row.body,
    externalUrl: row.external_url,
    rating: row.rating,
    publishedAt: row.published_at.toISOString(),
    sentiment: row.sentiment,
    triageSource: row.triage_source,
    matchedKeywords: row.matched_keywords ?? [],
    aiReason: row.ai_reason,
    aiReplyDraft: row.ai_reply_draft,
    aiSuggestCrmFollowup: row.ai_suggest_crm_followup,
    aiTriagedAt: row.ai_triaged_at ? row.ai_triaged_at.toISOString() : null,
    status: row.status,
    triageNote: row.triage_note,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at ? row.decided_at.toISOString() : null,
    conversationId: row.conversation_id,
    partyId: row.party_id,
    taskId: row.task_id,
    tainted: true,
    actorOrigin: row.actor_origin,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

const SOURCE_COLS = [
  'id',
  'kind',
  'name',
  'secret_hint',
  'feed_url',
  'connection_ids',
  'keywords',
  'negative_keywords',
  'spike_threshold',
  'enabled',
  'paused',
  'failures',
  'last_event_at',
  'last_checked_at',
  'last_error',
  'created_at',
  'updated_at',
] as const;

const ITEM_COLS = [
  'id',
  'source_id',
  'ingest_channel',
  'source_label',
  'external_id',
  'platform',
  'item_kind',
  'author_name',
  'author_handle',
  'title',
  'body',
  'external_url',
  'rating',
  'published_at',
  'sentiment',
  'triage_source',
  'matched_keywords',
  'ai_reason',
  'ai_reply_draft',
  'ai_suggest_crm_followup',
  'ai_triaged_at',
  'status',
  'triage_note',
  'decided_by',
  'decided_at',
  'conversation_id',
  'party_id',
  'task_id',
  'tainted',
  'actor_origin',
  'created_at',
  'updated_at',
] as const;

async function checkConnections(ctx: CommandContext, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const unique = [...new Set(ids)];
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.channel_connection')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', 'in', unique)
    .where('status', '<>', 'revoked')
    .execute();
  if (rows.length !== unique.length) throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kênh này');
}

function encodeCursor(publishedAt: Date, id: string): string {
  return `${publishedAt.toISOString()}|${id}`;
}

function decodeCursor(cursor: string): { publishedAt: Date; id: string } {
  const sep = cursor.lastIndexOf('|');
  if (sep <= 0) throw new DomainError('INVALID_CURSOR', 400, 'Con trỏ phân trang không hợp lệ');
  const iso = cursor.slice(0, sep);
  const id = cursor.slice(sep + 1);
  if (!zId.safeParse(id).success) throw new DomainError('INVALID_CURSOR', 400, 'Con trỏ phân trang không hợp lệ');
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new DomainError('INVALID_CURSOR', 400, 'Con trỏ phân trang không hợp lệ');
  return { publishedAt: new Date(ms), id };
}

export const listeningSourceList = defineQuery({
  name: 'social.listening.source.list',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<{ sources: SocialListeningSource[] }> => {
    requireUser(ctx);
    const rows = await ctx.trx
      .selectFrom('ludy_social.listening_source')
      .select([...SOURCE_COLS])
      .where('org_id', '=', ctx.orgId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .execute();
    return { sources: rows.map(mapSource) };
  },
});

export const listeningSourceCreate = defineCommand({
  name: 'social.listening.source.create',
  input: z
    .strictObject({
      id: zId.optional(),
      kind: z.enum(SOCIAL_LISTENING_SOURCE_KINDS),
      name: z.string().trim().min(1).max(120),
      hookKeyHash: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
      secretHint: z.string().min(1).max(16).nullable().optional(),
      sealedSecret: zSealedSecret.optional(),
      feedUrl: zHttpUrl.nullable().optional(),
      connectionIds: z.array(zId).max(20).optional(),
      keywords: z.array(zKeyword).max(SOCIAL_LISTENING_MAX_KEYWORDS).optional(),
      negativeKeywords: z.array(zKeyword).max(SOCIAL_LISTENING_MAX_KEYWORDS).optional(),
      spikeThreshold: z.number().int().min(1).max(100).optional(),
      enabled: z.boolean().optional(),
    })
    .refine((v) => v.kind !== 'rss' || Boolean(v.feedUrl), {
      message: 'feedUrl is required for rss sources',
      path: ['feedUrl'],
    })
    .refine((v) => v.kind !== 'webhook' || (Boolean(v.hookKeyHash) && Boolean(v.sealedSecret)), {
      message: 'hookKeyHash and sealedSecret are required for webhook sources',
      path: ['hookKeyHash'],
    }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input): Promise<{ source: SocialListeningSource }> => {
    const userId = requireUser(ctx);
    const connectionIds = input.connectionIds ? [...new Set(input.connectionIds)] : [];
    await checkConnections(ctx, connectionIds);

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(${`ludy_social.listening_source:${ctx.orgId}`}))`.execute(ctx.trx);
    const count = await ctx.trx
      .selectFrom('ludy_social.listening_source')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirstOrThrow();
    if (Number(count.n) >= SOCIAL_LISTENING_MAX_SOURCES_PER_ORG) {
      throw new DomainError(
        'LISTENING_SOURCE_LIMIT',
        409,
        `Mỗi tổ chức có tối đa ${SOCIAL_LISTENING_MAX_SOURCES_PER_ORG} nguồn theo dõi`,
        { limit: SOCIAL_LISTENING_MAX_SOURCES_PER_ORG },
      );
    }

    const id = input.id ?? randomUUID();
    const row = await ctx.trx
      .insertInto('ludy_social.listening_source')
      .values({
        org_id: ctx.orgId,
        id,
        kind: input.kind,
        name: input.name,
        hook_key_hash: input.kind === 'webhook' ? (input.hookKeyHash ?? null) : null,
        secret_hint: input.kind === 'webhook' ? (input.secretHint ?? null) : null,
        feed_url: input.kind === 'rss' ? (input.feedUrl ?? null) : null,
        connection_ids: input.kind === 'owned_mentions' ? connectionIds : [],
        keywords: dedupeKeywords(input.keywords),
        negative_keywords: dedupeKeywords(input.negativeKeywords),
        spike_threshold: input.spikeThreshold ?? 3,
        enabled: input.enabled ?? true,
        paused: false,
        failures: 0,
        created_by: userId,
        updated_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning([...SOURCE_COLS])
      .executeTakeFirstOrThrow();

    if (input.kind === 'webhook' && input.sealedSecret) {
      const envelope = Buffer.from(input.sealedSecret.envelopeBase64, 'base64');
      await sql`SELECT ludy_social.listening_source_secret_put(${row.id}::uuid, ${input.sealedSecret.keyId}, ${envelope})`.execute(ctx.trx);
    }

    ctx.audit({ source_id: row.id, kind: row.kind });
    return { source: mapSource(row) };
  },
});

export const listeningSourceUpdate = defineCommand({
  name: 'social.listening.source.update',
  input: zSocialListeningSourceUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'social.listening_source', id: input.id }),
  handler: async (ctx, input): Promise<{ source: SocialListeningSource }> => {
    const userId = requireUser(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_social.listening_source')
      .select(['id', 'kind', 'feed_url'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .executeTakeFirst();
    if (!existing) throw new DomainError('LISTENING_SOURCE_NOT_FOUND', 404, 'Không tìm thấy nguồn theo dõi này');

    const connectionIds = input.connectionIds ? [...new Set(input.connectionIds)] : undefined;
    if (connectionIds) await checkConnections(ctx, connectionIds);

    const nextFeedUrl = input.feedUrl === undefined ? existing.feed_url : input.feedUrl;
    if (existing.kind === 'rss' && !nextFeedUrl) {
      throw new DomainError('INVALID_SOURCE_FEED', 422, 'Nguồn RSS cần có đường dẫn nguồn tin hợp lệ');
    }

    const updated = await ctx.trx
      .updateTable('ludy_social.listening_source')
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.feedUrl !== undefined && existing.kind === 'rss' ? { feed_url: input.feedUrl } : {}),
        ...(connectionIds !== undefined && existing.kind === 'owned_mentions' ? { connection_ids: connectionIds } : {}),
        ...(input.keywords !== undefined ? { keywords: dedupeKeywords(input.keywords) } : {}),
        ...(input.negativeKeywords !== undefined ? { negative_keywords: dedupeKeywords(input.negativeKeywords) } : {}),
        ...(input.spikeThreshold !== undefined ? { spike_threshold: input.spikeThreshold } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.paused === undefined
          ? {}
          : input.paused
            ? { paused: true }
            : { paused: false, failures: 0, last_error: null }),
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning([...SOURCE_COLS])
      .executeTakeFirstOrThrow();

    ctx.audit({ source_id: updated.id, kind: updated.kind });
    return { source: mapSource(updated) };
  },
});

export const listeningSourceRotateSecret = defineCommand({
  name: 'social.listening.source.rotate_secret',
  input: z.strictObject({
    id: zId,
    hookKeyHash: z.string().regex(/^[0-9a-f]{64}$/),
    secretHint: z.string().min(1).max(16),
    sealedSecret: zSealedSecret,
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'social.listening_source', id: input.id }),
  handler: async (ctx, input): Promise<{ source: SocialListeningSource }> => {
    const userId = requireUser(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_social.listening_source')
      .select(['id', 'kind'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .executeTakeFirst();
    if (!existing) throw new DomainError('LISTENING_SOURCE_NOT_FOUND', 404, 'Không tìm thấy nguồn theo dõi này');
    if (existing.kind !== 'webhook') {
      throw new DomainError('NOT_WEBHOOK_SOURCE', 409, 'Chỉ nguồn webhook mới xoay được khóa ký');
    }

    const updated = await ctx.trx
      .updateTable('ludy_social.listening_source')
      .set({
        hook_key_hash: input.hookKeyHash,
        secret_hint: input.secretHint,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning([...SOURCE_COLS])
      .executeTakeFirstOrThrow();

    const envelope = Buffer.from(input.sealedSecret.envelopeBase64, 'base64');
    await sql`SELECT ludy_social.listening_source_secret_put(${updated.id}::uuid, ${input.sealedSecret.keyId}, ${envelope})`.execute(ctx.trx);

    ctx.audit({ source_id: updated.id, rotated: true });
    return { source: mapSource(updated) };
  },
});

export const listeningSourceRemove = defineCommand({
  name: 'social.listening.source.remove',
  input: z.strictObject({ id: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'social.listening_source', id: input.id }),
  handler: async (ctx, input): Promise<{ id: string; removed: true }> => {
    requireUser(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_social.listening_source')
      .select(['id', 'kind'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .executeTakeFirst();
    if (!existing) throw new DomainError('LISTENING_SOURCE_NOT_FOUND', 404, 'Không tìm thấy nguồn theo dõi này');

    if (existing.kind === 'webhook') {
      await sql`SELECT ludy_social.listening_source_secret_drop(${existing.id}::uuid)`.execute(ctx.trx);
    }
    await ctx.trx
      .deleteFrom('ludy_social.listening_source')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({ source_id: existing.id, kind: existing.kind });
    return { id: existing.id, removed: true };
  },
});

export const listeningSourceTestEvent = defineCommand({
  name: 'social.listening.source.test_event',
  input: z.strictObject({ id: zId }),
  // May emit social.listening.urgent_alert, which dispatches email/push notifications (plan §4.7).
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  target: (input) => ({ type: 'social.listening_source', id: input.id }),
  handler: async (
    ctx,
    input,
  ): Promise<{
    itemId: string;
    sentiment: SocialListeningItem['sentiment'];
    matchedKeywords: string[];
    urgent: boolean;
    spiked: boolean;
  }> => {
    const userId = requireUser(ctx);
    const source = await ctx.trx
      .selectFrom('ludy_social.listening_source')
      .select(['id', 'name', 'kind', 'keywords', 'negative_keywords', 'spike_threshold'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!source) throw new DomainError('LISTENING_SOURCE_NOT_FOUND', 404, 'Không tìm thấy nguồn theo dõi này');

    const sampleKeyword = source.negative_keywords[0] ?? source.keywords[0] ?? 'chất lượng';
    const title = `Sự kiện kiểm tra từ ${source.name}`;
    const body = `Khách phản ánh bức xúc (${sampleKeyword}), đề nghị kiểm tra đơn hàng và phản hồi sớm.`;
    const classified = classifyListeningItem({
      title,
      body,
      rating: 1,
      keywords: source.keywords,
      negativeKeywords: source.negative_keywords,
    });

    const itemId = randomUUID();
    const externalId = `test-${itemId}`;
    await ctx.trx
      .insertInto('ludy_social.listening_item')
      .values({
        org_id: ctx.orgId,
        id: itemId,
        source_id: source.id,
        ingest_channel: 'manual',
        source_label: source.name,
        external_id: externalId,
        platform: source.kind,
        item_kind: 'review',
        author_name: 'Sự kiện thử nghiệm',
        author_handle: null,
        title,
        body,
        external_url: null,
        rating: 1,
        published_at: ctx.now,
        sentiment: classified.sentiment,
        triage_source: 'rules',
        matched_keywords: classified.matchedKeywords,
        status: 'open',
        tainted: true,
        actor_origin: 'user',
        ai_grant_id: null,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .execute();

    await ctx.trx
      .updateTable('ludy_social.listening_source')
      .set({ last_event_at: ctx.now, updated_by: userId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', source.id)
      .execute();

    const { rows: negRows } = await sql<{ n: number }>`
      SELECT count(*)::int AS n
      FROM ludy_social.listening_item
      WHERE org_id = ${ctx.orgId}
        AND source_id = ${source.id}
        AND sentiment IN ('negative', 'urgent_complaint')
        AND created_at >= ${ctx.now}::timestamptz - interval '24 hours'`.execute(ctx.trx);
    const negative24h = negRows[0]?.n ?? 0;
    const spiked =
      classified.isNegativeOrUrgent &&
      isListeningSpike(negative24h, source.spike_threshold) &&
      negative24h === source.spike_threshold;
    if (classified.isUrgent || spiked) {
      await ctx.emit('social.listening.urgent_alert', {
        item_id: itemId,
        source_id: source.id,
        sentiment: classified.sentiment,
        spiked,
        spike_count: negative24h,
        spike_threshold: source.spike_threshold,
      });
    }

    ctx.audit({ source_id: source.id, item_id: itemId, sentiment: classified.sentiment, spiked });
    return {
      itemId,
      sentiment: classified.sentiment,
      matchedKeywords: classified.matchedKeywords,
      urgent: classified.isUrgent,
      spiked,
    };
  },
});

export const listeningItemsList = defineQuery({
  name: 'social.listening.item.list',
  input: zSocialListeningItemsListInput,
  access: ALL,
  handler: async (ctx, input): Promise<{ items: SocialListeningItem[]; nextCursor: string | null }> => {
    requireUser(ctx);
    const limit = Math.min(input.limit ?? LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT);
    const cursor = input.cursor ? decodeCursor(input.cursor) : null;

    let q = ctx.trx
      .selectFrom('ludy_social.listening_item')
      .select([...ITEM_COLS])
      .where('org_id', '=', ctx.orgId);

    if (input.status) q = q.where('status', '=', input.status);
    if (input.sentiment) q = q.where('sentiment', '=', input.sentiment);
    if (input.sourceId) q = q.where('source_id', '=', input.sourceId);
    if (input.platform) q = q.where('platform', '=', input.platform);
    if (input.itemKind) q = q.where('item_kind', '=', input.itemKind);
    if (input.query) {
      const pattern = `%${escapeLike(input.query)}%`;
      q = q.where((eb) =>
        eb.or([
          eb('body', 'ilike', pattern),
          eb('title', 'ilike', pattern),
          eb('author_name', 'ilike', pattern),
          eb('author_handle', 'ilike', pattern),
          eb('source_label', 'ilike', pattern),
          sql<boolean>`EXISTS (SELECT 1 FROM pg_catalog.unnest(matched_keywords) AS kw WHERE kw ILIKE ${pattern})`,
        ]),
      );
    }
    if (cursor) {
      q = q.where(sql<boolean>`(published_at, id) < (${cursor.publishedAt}::timestamptz, ${cursor.id}::uuid)`);
    }

    const rows = await q.orderBy('published_at', 'desc').orderBy('id', 'desc').limit(limit + 1).execute();
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const tail = page[page.length - 1];
    return {
      items: page.map(mapItem),
      nextCursor: hasMore && tail ? encodeCursor(tail.published_at, tail.id) : null,
    };
  },
});

export const listeningItemsSummary = defineQuery({
  name: 'social.listening.item.summary',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<SocialListeningItemsSummary> => {
    requireUser(ctx);
    const { rows } = await sql<{
      open_count: number;
      urgent_count: number;
      negative_24h: number;
      total_7d: number;
      unclassified_count: number;
      positive_count: number;
      neutral_count: number;
      negative_count: number;
      urgent_complaint_count: number;
    }>`
      SELECT
        count(*) FILTER (WHERE status = 'open')::int AS open_count,
        count(*) FILTER (WHERE status = 'open' AND sentiment = 'urgent_complaint')::int AS urgent_count,
        count(*) FILTER (WHERE sentiment IN ('negative', 'urgent_complaint') AND created_at >= pg_catalog.now() - interval '24 hours')::int AS negative_24h,
        count(*) FILTER (WHERE created_at >= pg_catalog.now() - interval '7 days')::int AS total_7d,
        count(*) FILTER (WHERE sentiment = 'unclassified')::int AS unclassified_count,
        count(*) FILTER (WHERE sentiment = 'positive')::int AS positive_count,
        count(*) FILTER (WHERE sentiment = 'neutral')::int AS neutral_count,
        count(*) FILTER (WHERE sentiment = 'negative')::int AS negative_count,
        count(*) FILTER (WHERE sentiment = 'urgent_complaint')::int AS urgent_complaint_count
      FROM ludy_social.listening_item
      WHERE org_id = ${ctx.orgId}`.execute(ctx.trx);
    const r = rows[0];
    return {
      openCount: r?.open_count ?? 0,
      urgentCount: r?.urgent_count ?? 0,
      negative24h: r?.negative_24h ?? 0,
      total7d: r?.total_7d ?? 0,
      bySentiment: {
        unclassified: r?.unclassified_count ?? 0,
        positive: r?.positive_count ?? 0,
        neutral: r?.neutral_count ?? 0,
        negative: r?.negative_count ?? 0,
        urgent_complaint: r?.urgent_complaint_count ?? 0,
      },
    };
  },
});

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

function buildTrendWindow(now: Date, range: SocialListeningTrendRange) {
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  if (range === '90d') {
    const todayDow = new Date(todayUtc).getUTCDay();
    const currentWeekStartUtc = todayUtc - ((todayDow + 6) % 7) * DAY_MS;
    const windowStartDay = todayUtc - 89 * DAY_MS;
    const windowStartDow = new Date(windowStartDay).getUTCDay();
    const startUtc = windowStartDay - ((windowStartDow + 6) % 7) * DAY_MS;
    const upperBoundUtc = currentWeekStartUtc + WEEK_MS;
    const weekCount = Math.round((upperBoundUtc - startUtc) / WEEK_MS);
    const bucketStarts = Array.from({ length: weekCount }, (_, i) => new Date(startUtc + i * WEEK_MS).toISOString());
    return {
      granularity: 'week' as const,
      cutoff: new Date(startUtc),
      upperBound: new Date(upperBoundUtc),
      bucketStarts,
    };
  }
  const dayCount = range === '7d' ? 7 : 30;
  const startUtc = todayUtc - (dayCount - 1) * DAY_MS;
  const upperBoundUtc = todayUtc + DAY_MS;
  const bucketStarts = Array.from({ length: dayCount }, (_, i) => new Date(startUtc + i * DAY_MS).toISOString());
  return {
    granularity: 'day' as const,
    cutoff: new Date(startUtc),
    upperBound: new Date(upperBoundUtc),
    bucketStarts,
  };
}

export const listeningItemsTrends = defineQuery({
  name: 'social.listening.item.trends',
  input: zSocialListeningItemsTrendsInput,
  access: ALL,
  handler: async (ctx, input): Promise<SocialListeningItemsTrends> => {
    requireUser(ctx);
    const { granularity, cutoff, upperBound, bucketStarts } = buildTrendWindow(new Date(), input.range);
    const truncUnit = granularity === 'week' ? sql.raw("'week'") : sql.raw("'day'");
    const sourceFilter = input.sourceId ? sql`AND source_id = ${input.sourceId}::uuid` : sql.raw('');

    const { rows: bucketRows } = await sql<{
      bucket_start: Date | string;
      total: number;
      positive: number;
      neutral: number;
      negative: number;
      urgent_complaint: number;
      unclassified: number;
      rated_count: number;
      rating_sum: number;
    }>`
      SELECT
        pg_catalog.date_trunc(${truncUnit}, published_at, 'UTC') AS bucket_start,
        count(*)::int AS total,
        count(*) FILTER (WHERE sentiment = 'positive')::int AS positive,
        count(*) FILTER (WHERE sentiment = 'neutral')::int AS neutral,
        count(*) FILTER (WHERE sentiment = 'negative')::int AS negative,
        count(*) FILTER (WHERE sentiment = 'urgent_complaint')::int AS urgent_complaint,
        count(*) FILTER (WHERE sentiment = 'unclassified')::int AS unclassified,
        count(rating)::int AS rated_count,
        coalesce(sum(rating), 0)::int AS rating_sum
      FROM ludy_social.listening_item
      WHERE org_id = ${ctx.orgId}
        AND status = ANY(ARRAY['open', 'acknowledged', 'resolved', 'dismissed']::text[])
        AND published_at >= ${cutoff}::timestamptz
        AND published_at < ${upperBound}::timestamptz
        ${sourceFilter}
      GROUP BY 1
      ORDER BY 1 ASC`.execute(ctx.trx);

    const byStart = new Map<string, SocialListeningTrendBucket>();
    let ratingCount = 0;
    let ratingSum = 0;
    for (const row of bucketRows) {
      const iso = row.bucket_start instanceof Date ? row.bucket_start.toISOString() : new Date(row.bucket_start).toISOString();
      byStart.set(iso, {
        bucketStart: iso,
        total: row.total,
        positive: row.positive,
        neutral: row.neutral,
        negative: row.negative,
        urgentComplaint: row.urgent_complaint,
        unclassified: row.unclassified,
      });
      ratingCount += row.rated_count;
      ratingSum += row.rating_sum;
    }

    const totals: SocialListeningTrendCounts = {
      total: 0,
      positive: 0,
      neutral: 0,
      negative: 0,
      urgentComplaint: 0,
      unclassified: 0,
    };

    const buckets: SocialListeningTrendBucket[] = bucketStarts.map((bucketStart) => {
      const hit = byStart.get(bucketStart);
      const bucket: SocialListeningTrendBucket = hit ?? {
        bucketStart,
        total: 0,
        positive: 0,
        neutral: 0,
        negative: 0,
        urgentComplaint: 0,
        unclassified: 0,
      };
      totals.total += bucket.total;
      totals.positive += bucket.positive;
      totals.neutral += bucket.neutral;
      totals.negative += bucket.negative;
      totals.urgentComplaint += bucket.urgentComplaint;
      totals.unclassified += bucket.unclassified;
      return bucket;
    });

    const ratingAverage = ratingCount > 0 ? Math.round((ratingSum / ratingCount) * 10) / 10 : null;

    const { rows: keywordRows } = await sql<{ keyword: string; count: number }>`
      SELECT
        kw AS keyword,
        count(*)::int AS count
      FROM ludy_social.listening_item
      CROSS JOIN LATERAL pg_catalog.unnest(matched_keywords) AS kw
      WHERE org_id = ${ctx.orgId}
        AND status = ANY(ARRAY['open', 'acknowledged', 'resolved', 'dismissed']::text[])
        AND published_at >= ${cutoff}::timestamptz
        AND published_at < ${upperBound}::timestamptz
        ${sourceFilter}
        AND pg_catalog.btrim(kw) <> ''
      GROUP BY kw
      ORDER BY count DESC, kw ASC
      LIMIT 10`.execute(ctx.trx);

    const { rows: platformRows } = await sql<{ platform: string; count: number; negative_count: number }>`
      SELECT
        platform,
        count(*)::int AS count,
        count(*) FILTER (WHERE sentiment IN ('negative', 'urgent_complaint'))::int AS negative_count
      FROM ludy_social.listening_item
      WHERE org_id = ${ctx.orgId}
        AND status = ANY(ARRAY['open', 'acknowledged', 'resolved', 'dismissed']::text[])
        AND published_at >= ${cutoff}::timestamptz
        AND published_at < ${upperBound}::timestamptz
        ${sourceFilter}
      GROUP BY platform
      ORDER BY count DESC, platform ASC
      LIMIT 10`.execute(ctx.trx);

    return {
      range: input.range,
      granularity,
      buckets,
      totals,
      ratings: {
        average: ratingAverage,
        count: ratingCount,
      },
      topKeywords: keywordRows.map((r) => ({ keyword: r.keyword, count: r.count })),
      topPlatforms: platformRows.map((r) => ({
        platform: r.platform,
        count: r.count,
        negativeCount: r.negative_count,
      })),
    };
  },
});

// Shared bounded, index-backed weekly listening digest query used by both social.listening.digest.weekly
// and the Monday 08:00 social.digest email command (#10226).
export async function queryListeningDigestWindow(
  trx: CommandContext['trx'],
  orgId: string,
  opts: {
    prevStart: Date;
    windowStart: Date;
    windowEnd: Date;
    sourceId?: string;
  },
): Promise<SocialListeningWeeklyDigest> {
  const { prevStart, windowStart, windowEnd, sourceId } = opts;
  const sourceFilter = sourceId ? sql`AND source_id = ${sourceId}::uuid` : sql.raw('');

  const { rows: aggRows } = await sql<{
    total: number;
    prev_total: number;
    positive: number;
    neutral: number;
    negative: number;
    urgent_complaint: number;
    unclassified: number;
    prev_negative_and_urgent: number;
    review_count: number;
    rating_sum: number;
    prev_review_count: number;
    prev_rating_sum: number;
    unresolved_urgent_count: number;
  }>`
    SELECT
      count(*) FILTER (WHERE published_at >= ${windowStart}::timestamptz)::int AS total,
      count(*) FILTER (WHERE published_at < ${windowStart}::timestamptz)::int AS prev_total,
      count(*) FILTER (WHERE published_at >= ${windowStart}::timestamptz AND sentiment = 'positive')::int AS positive,
      count(*) FILTER (WHERE published_at >= ${windowStart}::timestamptz AND sentiment = 'neutral')::int AS neutral,
      count(*) FILTER (WHERE published_at >= ${windowStart}::timestamptz AND sentiment = 'negative')::int AS negative,
      count(*) FILTER (WHERE published_at >= ${windowStart}::timestamptz AND sentiment = 'urgent_complaint')::int AS urgent_complaint,
      count(*) FILTER (WHERE published_at >= ${windowStart}::timestamptz AND sentiment = 'unclassified')::int AS unclassified,
      count(*) FILTER (WHERE published_at < ${windowStart}::timestamptz AND sentiment IN ('negative', 'urgent_complaint'))::int AS prev_negative_and_urgent,
      count(rating) FILTER (WHERE published_at >= ${windowStart}::timestamptz)::int AS review_count,
      coalesce(sum(rating) FILTER (WHERE published_at >= ${windowStart}::timestamptz), 0)::int AS rating_sum,
      count(rating) FILTER (WHERE published_at < ${windowStart}::timestamptz)::int AS prev_review_count,
      coalesce(sum(rating) FILTER (WHERE published_at < ${windowStart}::timestamptz), 0)::int AS prev_rating_sum,
      count(*) FILTER (
        WHERE published_at >= ${windowStart}::timestamptz
          AND status IN ('open', 'acknowledged')
          AND sentiment IN ('urgent_complaint', 'negative')
      )::int AS unresolved_urgent_count
    FROM ludy_social.listening_item
    WHERE org_id = ${orgId}::uuid
      AND status = ANY(ARRAY['open', 'acknowledged', 'resolved', 'dismissed']::text[])
      AND published_at >= ${prevStart}::timestamptz
      AND published_at < ${windowEnd}::timestamptz
      ${sourceFilter}`.execute(trx);

  const agg = aggRows[0];
  const total = agg?.total ?? 0;
  const unresolvedUrgentCount = agg?.unresolved_urgent_count ?? 0;

  let topUrgentRows: Array<{
    id: string;
    platform: string;
    item_kind: SocialListeningItemKind;
    author_name: string | null;
    title: string | null;
    body: string;
    rating: number | null;
    sentiment: SocialListeningSentiment;
    published_at: Date;
  }> = [];

  if (unresolvedUrgentCount > 0) {
    const res = await sql<{
      id: string;
      platform: string;
      item_kind: SocialListeningItemKind;
      author_name: string | null;
      title: string | null;
      body: string;
      rating: number | null;
      sentiment: SocialListeningSentiment;
      published_at: Date;
    }>`
      SELECT id, platform, item_kind, author_name, title, body, rating, sentiment, published_at
      FROM ludy_social.listening_item
      WHERE org_id = ${orgId}::uuid
        AND status = ANY(ARRAY['open', 'acknowledged']::text[])
        AND sentiment IN ('urgent_complaint', 'negative')
        AND published_at >= ${windowStart}::timestamptz
        AND published_at < ${windowEnd}::timestamptz
        ${sourceFilter}
      ORDER BY (CASE WHEN sentiment = 'urgent_complaint' THEN 0 ELSE 1 END) ASC, published_at DESC, id DESC
      LIMIT ${LISTENING_DIGEST_TOP_URGENT}::int`.execute(trx);
    topUrgentRows = res.rows;
  }

  let keywordRows: Array<{ keyword: string; count: number }> = [];
  let platformRows: Array<{ platform: string; count: number; negative_count: number }> = [];

  if (total > 0) {
    const kwRes = await sql<{ keyword: string; count: number }>`
      SELECT
        kw AS keyword,
        count(*)::int AS count
      FROM ludy_social.listening_item
      CROSS JOIN LATERAL pg_catalog.unnest(matched_keywords) AS kw
      WHERE org_id = ${orgId}::uuid
        AND status = ANY(ARRAY['open', 'acknowledged', 'resolved', 'dismissed']::text[])
        AND published_at >= ${windowStart}::timestamptz
        AND published_at < ${windowEnd}::timestamptz
        ${sourceFilter}
        AND pg_catalog.btrim(kw) <> ''
      GROUP BY kw
      ORDER BY count DESC, kw ASC
      LIMIT ${LISTENING_DIGEST_TOP_KEYWORDS}::int`.execute(trx);
    keywordRows = kwRes.rows;

    const platRes = await sql<{ platform: string; count: number; negative_count: number }>`
      SELECT
        platform,
        count(*)::int AS count,
        count(*) FILTER (WHERE sentiment IN ('negative', 'urgent_complaint'))::int AS negative_count
      FROM ludy_social.listening_item
      WHERE org_id = ${orgId}::uuid
        AND status = ANY(ARRAY['open', 'acknowledged', 'resolved', 'dismissed']::text[])
        AND published_at >= ${windowStart}::timestamptz
        AND published_at < ${windowEnd}::timestamptz
        ${sourceFilter}
      GROUP BY platform
      ORDER BY count DESC, platform ASC
      LIMIT ${LISTENING_DIGEST_TOP_PLATFORMS}::int`.execute(trx);
    platformRows = platRes.rows;
  }

  return computeListeningWeeklyDigest({
    windowStart: windowStart.toISOString(),
    windowEnd: windowEnd.toISOString(),
    total,
    prevTotal: agg?.prev_total ?? 0,
    sentiment: {
      positive: agg?.positive ?? 0,
      neutral: agg?.neutral ?? 0,
      negative: agg?.negative ?? 0,
      urgent_complaint: agg?.urgent_complaint ?? 0,
      unclassified: agg?.unclassified ?? 0,
    },
    prevNegativeAndUrgent: agg?.prev_negative_and_urgent ?? 0,
    reviewCount: agg?.review_count ?? 0,
    ratingSum: agg?.rating_sum ?? 0,
    prevReviewCount: agg?.prev_review_count ?? 0,
    prevRatingSum: agg?.prev_rating_sum ?? 0,
    unresolvedUrgentCount,
    topUrgentItems: topUrgentRows.map((r) => ({
      id: r.id,
      platform: r.platform,
      itemKind: r.item_kind,
      authorName: r.author_name,
      title: r.title,
      body: r.body,
      rating: r.rating,
      sentiment: r.sentiment,
      publishedAt: r.published_at instanceof Date ? r.published_at.toISOString() : new Date(r.published_at).toISOString(),
    })),
    topKeywords: keywordRows.map((r) => ({ keyword: r.keyword, count: r.count })),
    topPlatforms: platformRows.map((r) => ({
      platform: r.platform,
      count: r.count,
      negativeCount: r.negative_count,
    })),
  });
}

export const listeningDigestWeekly = defineQuery({
  name: 'social.listening.digest.weekly',
  input: zSocialListeningWeeklyDigestInput,
  access: ALL,
  handler: async (ctx, input): Promise<SocialListeningWeeklyDigest> => {
    requireUser(ctx);
    const windowEnd = new Date();
    const windowStart = new Date(windowEnd.getTime() - WEEK_MS);
    const prevStart = new Date(windowEnd.getTime() - 2 * WEEK_MS);
    return queryListeningDigestWindow(ctx.trx, ctx.orgId, {
      prevStart,
      windowStart,
      windowEnd,
      ...(input.sourceId ? { sourceId: input.sourceId } : {}),
    });
  },
});

export const listeningItemGet = defineQuery({
  name: 'social.listening.item.get',
  input: z.strictObject({ id: zId }),
  access: ALL,
  handler: async (ctx, input): Promise<{ item: SocialListeningItem; aiStopped: boolean; aiBudgetSpent: boolean }> => {
    requireUser(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_social.listening_item')
      .select([...ITEM_COLS])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .executeTakeFirst();
    if (!row) throw new DomainError('LISTENING_ITEM_NOT_FOUND', 404, 'Không tìm thấy mục theo dõi này');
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
        ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'social', NULL::uuid) AS budget_spent`.execute(ctx.trx);
    const gate = aiGateRes.rows[0];
    return {
      item: mapItem(row),
      aiStopped: gate?.ai_stopped === true,
      aiBudgetSpent: gate?.budget_spent === true,
    };
  },
});

export const listeningItemTriage = defineCommand({
  name: 'social.listening.item.triage',
  input: zSocialListeningItemTriageInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  target: (input) => ({ type: 'social.listening_item', id: input.id }),
  handler: async (ctx, input): Promise<{ item: SocialListeningItem }> => {
    const userId = requireUser(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_social.listening_item')
      .select(['id', 'status', 'sentiment', 'triage_note', 'decided_by', 'decided_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .executeTakeFirst();
    if (!existing) throw new DomainError('LISTENING_ITEM_NOT_FOUND', 404, 'Không tìm thấy mục theo dõi này');

    const nextStatus = input.status ?? existing.status;
    const statusChanged = nextStatus !== existing.status;
    const nextDecidedBy = !statusChanged ? existing.decided_by : nextStatus === 'open' ? null : userId;
    const nextDecidedAt = !statusChanged ? existing.decided_at : nextStatus === 'open' ? null : ctx.now;

    const updated = await ctx.trx
      .updateTable('ludy_social.listening_item')
      .set({
        status: nextStatus,
        ...(input.sentiment !== undefined ? { sentiment: input.sentiment, triage_source: 'human' as const } : {}),
        ...(input.triageNote !== undefined ? { triage_note: input.triageNote } : {}),
        decided_by: nextDecidedBy,
        decided_at: nextDecidedAt,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning([...ITEM_COLS])
      .executeTakeFirstOrThrow();

    ctx.audit({ item_id: updated.id, status: updated.status, sentiment: updated.sentiment });
    return { item: mapItem(updated) };
  },
});

export const listeningItemTriageAiSave = defineCommand({
  name: 'social.listening.item.triage_ai_save',
  input: z.strictObject({
    id: zId,
    sentiment: z.enum(SOCIAL_LISTENING_SENTIMENTS),
    reason: z.string().trim().min(1).max(500),
    suggestedReply: z.string().trim().max(2000).nullable(),
    suggestCrmFollowup: z.boolean(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  target: (input) => ({ type: 'social.listening_item', id: input.id }),
  handler: async (ctx, input): Promise<{ item: SocialListeningItem }> => {
    requireUser(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_social.listening_item')
      .select(['id', 'triage_source'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .executeTakeFirst();
    if (!existing) throw new DomainError('LISTENING_ITEM_NOT_FOUND', 404, 'Không tìm thấy mục theo dõi này');

    const preserveHuman = existing.triage_source === 'human';
    const updated = await ctx.trx
      .updateTable('ludy_social.listening_item')
      .set({
        ...(!preserveHuman ? { sentiment: input.sentiment, triage_source: 'uy_ai' as const } : {}),
        ai_reason: input.reason,
        ai_reply_draft: input.suggestedReply,
        ai_suggest_crm_followup: input.suggestCrmFollowup,
        ai_triaged_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning([...ITEM_COLS])
      .executeTakeFirstOrThrow();

    ctx.audit({ item_id: updated.id, sentiment: updated.sentiment, triage_source: updated.triage_source });
    return { item: mapItem(updated) };
  },
});

export const listeningItemLinkParty = defineCommand({
  name: 'social.listening.item.link_party',
  input: z.strictObject({ id: zId, partyId: zId.nullable() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  target: (input) => ({ type: 'social.listening_item', id: input.id }),
  handler: async (ctx, input): Promise<{ item: SocialListeningItem }> => {
    requireUser(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_social.listening_item')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .executeTakeFirst();
    if (!existing) throw new DomainError('LISTENING_ITEM_NOT_FOUND', 404, 'Không tìm thấy mục theo dõi này');

    if (input.partyId !== null) {
      const party = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.partyId)
        .executeTakeFirst();
      if (!party) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy khách hàng hoặc đối tác này');
    }

    const updated = await ctx.trx
      .updateTable('ludy_social.listening_item')
      .set({ party_id: input.partyId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning([...ITEM_COLS])
      .executeTakeFirstOrThrow();

    ctx.audit({ item_id: updated.id, party_id: updated.party_id });
    return { item: mapItem(updated) };
  },
});

export const listeningItemCreateFollowupTask = defineCommand({
  name: 'social.listening.item.create_followup_task',
  input: z.strictObject({
    id: zId,
    title: z.string().trim().min(1).max(240).optional(),
    dueAt: z.iso.datetime({ offset: true }).nullable().optional(),
    assigneeUserId: zId.nullable().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  target: (input) => ({ type: 'social.listening_item', id: input.id }),
  handler: async (ctx, input): Promise<{ item: SocialListeningItem; taskId: string }> => {
    requireUser(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_social.listening_item')
      .select(['id', 'title', 'body', 'platform', 'author_name', 'external_url', 'task_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('LISTENING_ITEM_NOT_FOUND', 404, 'Không tìm thấy mục theo dõi này');
    if (existing.task_id) {
      throw new DomainError('FOLLOWUP_TASK_EXISTS', 409, 'Mục này đã có công việc xử lý rồi', { taskId: existing.task_id });
    }

    let assigneePositionId: string | null = null;
    if (input.assigneeUserId) {
      const pos = await ctx.trx
        .selectFrom('ludy_kernel.position')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('holder_user_id', '=', input.assigneeUserId)
        .where('status', '=', 'active')
        .orderBy('created_at', 'asc')
        .executeTakeFirst();
      assigneePositionId = pos?.id ?? null;
    }

    const defaultTitle = `Xử lý phản hồi trên ${existing.platform}${existing.author_name ? ` (${existing.author_name})` : ''}`.slice(0, 240);
    const title = input.title ?? defaultTitle;
    const excerpt = existing.body.replace(/\s+/g, ' ').trim().slice(0, 800);
    const descriptionParts = [
      existing.title ? `Tiêu đề: ${existing.title}` : null,
      `Nội dung: ${excerpt}`,
      existing.external_url ? `Liên kết: ${existing.external_url}` : null,
    ].filter((part): part is string => part !== null);

    const due = input.dueAt ? new Date(Date.parse(input.dueAt)).toISOString() : undefined;
    const created = (await ctx.run('kernel.task.create', {
      title,
      description: descriptionParts.join('\n'),
      assigneePositionId,
      ...(due ? { due } : {}),
    })) as { taskId: string };

    const updated = await ctx.trx
      .updateTable('ludy_social.listening_item')
      .set({ task_id: created.taskId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning([...ITEM_COLS])
      .executeTakeFirstOrThrow();

    ctx.audit({ item_id: updated.id, task_id: created.taskId });
    return { item: mapItem(updated), taskId: created.taskId };
  },
});

export const mcpListeningIngest = defineCommand({
  name: 'social.mcp.listening_ingest',
  input: zSocialMcpListeningIngestInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  mcp: { scope: 'ludy.engage.write' },
  handler: async (ctx, input): Promise<SocialMcpListeningIngestOutput> => {
    const grant = requireMcpGrant(ctx, { companyOnly: true, scope: 'ludy.engage.write' });
    const userId = requireUser(ctx);
    const candidateId = randomUUID();
    const publishedAt = input.publishedAt ? new Date(Date.parse(input.publishedAt)) : ctx.now;
    const externalUrl = sanitizeListeningUrl(input.externalUrl);

    // No .returning(): mcp_engage_write is INSERT-only on ludy_social.listening_item (SELECT returns 0 rows under RLS).
    const res = await ctx.trx
      .insertInto('ludy_social.listening_item')
      .values({
        org_id: ctx.orgId,
        id: candidateId,
        source_id: null,
        ingest_channel: 'mcp_external',
        source_label: input.sourceLabel,
        external_id: input.externalId,
        platform: input.platform,
        item_kind: input.itemKind,
        author_name: input.authorName?.trim() || null,
        author_handle: input.authorHandle?.trim() || null,
        title: input.title?.trim() || null,
        body: input.body,
        external_url: externalUrl,
        rating: input.rating ?? null,
        published_at: publishedAt,
        sentiment: 'unclassified',
        triage_source: 'rules',
        matched_keywords: [],
        status: 'open',
        tainted: true,
        actor_origin: 'mcp',
        ai_grant_id: grant.grantId,
        created_by: userId,
        decided_by: null,
        decided_at: null,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .onConflict((oc) => oc.doNothing())
      .executeTakeFirst();

    const inserted = Number(res?.numInsertedOrUpdatedRows ?? 0n) > 0;
    ctx.audit({
      item_id: inserted ? candidateId : null,
      inserted,
      platform: input.platform,
      item_kind: input.itemKind,
    });
    return {
      itemId: inserted ? candidateId : null,
      inserted,
      status: 'open',
      sentiment: 'unclassified',
      tainted: true,
    };
  },
});

export const listeningCommands = [
  listeningSourceCreate,
  listeningSourceUpdate,
  listeningSourceRotateSecret,
  listeningSourceRemove,
  listeningSourceTestEvent,
  listeningItemTriage,
  listeningItemTriageAiSave,
  listeningItemLinkParty,
  listeningItemCreateFollowupTask,
  mcpListeningIngest,
];

export const listeningQueries = [
  listeningSourceList,
  listeningItemsList,
  listeningItemsSummary,
  listeningItemsTrends,
  listeningDigestWeekly,
  listeningItemGet,
];

export {
  SOCIAL_LISTENING_INGEST_CHANNELS,
  SOCIAL_LISTENING_ITEM_KINDS,
  SOCIAL_LISTENING_ITEM_STATUSES,
  SOCIAL_LISTENING_SENTIMENTS,
  SOCIAL_LISTENING_SOURCE_KINDS,
  SOCIAL_LISTENING_TRIAGE_SOURCES,
};
