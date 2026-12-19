// SPDX-License-Identifier: AGPL-3.0-only
// Optional OSS-safe RSS & owned-channel mention listening monitors (#9894 Slice 2).
// System commands executed through Runtime.execute() by the worker and admin scanNow RPC.
import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import { zId } from '@ludy/kernel-contract';
import type { MemberRole, SocialListeningSourceKind } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';
import { classifyListeningItem, isListeningSpike, sanitizeListeningUrl } from './domain/listening.ts';
import { zFeedResult } from './feeds.ts';

const ADMINS: readonly MemberRole[] = ['owner', 'admin'];

export const LISTENING_SWEEP_MS = 5 * 60_000;
export const LISTENING_PAUSE_AFTER_FAILURES = 5;
export const LISTENING_ITEMS_PER_RUN = 50;
const OWNED_SCAN_INITIAL_LOOKBACK_HOURS = 48;
const OWNED_SCAN_OVERLAP_MINUTES = 5;
const OWNED_SCAN_RAW_LIMIT = 200;

export interface ListeningMonitorSource {
  id: string;
  kind: SocialListeningSourceKind;
  name: string;
  feedUrl: string | null;
  connectionIds: string[];
  enabled: boolean;
  paused: boolean;
}

export interface ListeningMonitorRunResult {
  inserted: number;
  urgent: number;
  paused: boolean;
  error: string | null;
}

function hashExternalKey(prefix: string, rawKey: string): string {
  return `${prefix}:${createHash('sha256').update(rawKey).digest('hex').slice(0, 48)}`;
}

async function emitUrgentIfNeeded(
  ctx: CommandContext,
  args: {
    itemId: string;
    sourceId: string;
    platform: string;
    itemKind: 'news' | 'owned_comment';
    sentiment: 'unclassified' | 'positive' | 'neutral' | 'negative' | 'urgent_complaint';
    isUrgent: boolean;
    isNegativeOrUrgent: boolean;
    spikeThreshold: number;
  },
): Promise<boolean> {
  let negative24h = 0;
  let spiked = false;
  if (args.isNegativeOrUrgent) {
    const { rows } = await sql<{ n: number }>`
      SELECT count(*)::int AS n
      FROM ludy_social.listening_item
      WHERE org_id = ${ctx.orgId}
        AND source_id = ${args.sourceId}
        AND sentiment IN ('negative', 'urgent_complaint')
        AND created_at >= ${ctx.now}::timestamptz - interval '24 hours'`.execute(ctx.trx);
    negative24h = rows[0]?.n ?? 0;
    spiked = isListeningSpike(negative24h, args.spikeThreshold) && negative24h === args.spikeThreshold;
  }
  if (!args.isUrgent && !spiked) return false;
  await ctx.emit('social.listening.urgent_alert', {
    item_id: args.itemId,
    source_id: args.sourceId,
    platform: args.platform,
    item_kind: args.itemKind,
    sentiment: args.sentiment,
    spiked,
    spike_count: negative24h,
    spike_threshold: args.spikeThreshold,
  });
  return true;
}

// Worker load of an active listening source before running network I/O outside any DB transaction.
export const listeningSourceLoadForWorker = defineQuery({
  name: 'social.listening.source.load_for_worker',
  input: z.strictObject({ sourceId: zId }),
  access: 'system',
  handler: async (ctx, input): Promise<ListeningMonitorSource | null> => {
    const row = await ctx.trx
      .selectFrom('ludy_social.listening_source')
      .select(['id', 'kind', 'name', 'feed_url', 'connection_ids', 'enabled', 'paused'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.sourceId)
      .executeTakeFirst();
    if (!row || !row.enabled || row.paused) return null;
    return {
      id: row.id,
      kind: row.kind,
      name: row.name,
      feedUrl: row.feed_url,
      connectionIds: row.connection_ids ?? [],
      enabled: row.enabled,
      paused: row.paused,
    };
  },
});

// Admin-gated on-demand scan request: marks an RSS or owned_mentions source immediately due for the background
// worker (last_checked_at = NULL, unpaused, failures reset) and emits social.listening.scan_requested.
// Runs under authenticated user context on ludy_app (zero system-context calls from API, zero XML parsing in API).
export const listeningSourceRequestScan = defineCommand({
  name: 'social.listening.source.request_scan',
  input: z.strictObject({ id: zId }),
  risk: 'R1',
  sideEffect: 'none',
  access: ADMINS,
  target: (input) => ({ type: 'social.listening_source', id: input.id }),
  handler: async (ctx, input): Promise<{ queued: true; paused: boolean }> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
    }
    const row = await ctx.trx
      .selectFrom('ludy_social.listening_source')
      .select(['id', 'kind', 'feed_url', 'enabled'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!row) throw new DomainError('LISTENING_SOURCE_NOT_FOUND', 404, 'Không tìm thấy nguồn theo dõi này');
    if (!row.enabled) {
      throw new DomainError('INVALID_SOURCE_FEED', 409, 'Nguồn theo dõi đang tắt; hãy bật lại trước khi quét');
    }
    if (row.kind !== 'rss' && row.kind !== 'owned_mentions') {
      throw new DomainError('INVALID_SOURCE_FEED', 422, 'Chỉ nguồn RSS hoặc bình luận kênh đã kết nối mới hỗ trợ quét trực tiếp');
    }
    if (row.kind === 'rss' && !row.feed_url) {
      throw new DomainError('INVALID_SOURCE_FEED', 422, 'Nguồn RSS cần có đường dẫn nguồn tin hợp lệ');
    }
    await ctx.trx
      .updateTable('ludy_social.listening_source')
      .set({
        paused: false,
        failures: 0,
        last_error: null,
        last_checked_at: null,
        updated_by: ctx.actor.userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();
    await ctx.emit('social.listening.scan_requested', { source_id: row.id, kind: row.kind });
    ctx.audit({ source_id: row.id, kind: row.kind });
    return { queued: true, paused: false };
  },
});

// Record one RSS feed read fetched through guardedFetch + crove-extract.
export const listeningRssRecord = defineCommand({
  name: 'social.listening.rss_record',
  input: z.strictObject({
    sourceId: zId,
    result: zFeedResult,
    allowPaused: z.boolean().optional(),
  }),
  // May emit social.listening.urgent_alert, which dispatches email/push notifications (plan §4.7).
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  target: (input) => ({ type: 'social.listening_source', id: input.sourceId }),
  handler: async (ctx, input): Promise<ListeningMonitorRunResult> => {
    const source = await ctx.trx
      .selectFrom('ludy_social.listening_source')
      .select(['id', 'kind', 'name', 'keywords', 'negative_keywords', 'spike_threshold', 'enabled', 'paused', 'failures'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.sourceId)
      .forNoKeyUpdate()
      .executeTakeFirst();

    if (!source || source.kind !== 'rss') {
      return { inserted: 0, urgent: 0, paused: false, error: null };
    }
    if (!input.allowPaused && (!source.enabled || source.paused)) {
      return { inserted: 0, urgent: 0, paused: source.paused, error: null };
    }

    if (!input.result.ok) {
      const failures = Math.min(100, source.failures + 1);
      const paused = failures >= LISTENING_PAUSE_AFTER_FAILURES;
      const errCode = input.result.error.slice(0, 500);
      await ctx.trx
        .updateTable('ludy_social.listening_source')
        .set({
          failures,
          last_error: errCode,
          last_checked_at: ctx.now,
          paused,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', source.id)
        .execute();
      ctx.audit({ source_id: source.id, ok: false, failures, paused });
      return { inserted: 0, urgent: 0, paused, error: errCode };
    }

    const filterByKeywords = source.keywords.length > 0 || source.negative_keywords.length > 0;
    const seenKeys = new Set<string>();
    const authorFallback = input.result.title?.trim().slice(0, 160) || null;
    let inserted = 0;
    let urgent = 0;

    for (const item of input.result.items) {
      if (inserted >= LISTENING_ITEMS_PER_RUN) break;
      const extId = hashExternalKey('rss', item.key);
      if (seenKeys.has(extId)) continue;
      seenKeys.add(extId);

      const title = item.title?.trim().slice(0, 300) || null;
      const rawBody = (item.summary?.trim() || item.title?.trim() || '').slice(0, 4000);
      if (!rawBody) continue;

      const classified = classifyListeningItem({
        title,
        body: rawBody,
        keywords: source.keywords,
        negativeKeywords: source.negative_keywords,
      });
      if (filterByKeywords && classified.matchedKeywords.length === 0) continue;

      const parsedPublished = item.publishedAt ? Date.parse(item.publishedAt) : Number.NaN;
      const publishedAt = Number.isFinite(parsedPublished) ? new Date(parsedPublished) : ctx.now;
      const candidateId = randomUUID();
      const row = await ctx.trx
        .insertInto('ludy_social.listening_item')
        .values({
          org_id: ctx.orgId,
          id: candidateId,
          source_id: source.id,
          ingest_channel: 'rss',
          source_label: source.name,
          external_id: extId,
          platform: 'rss',
          item_kind: 'news',
          author_name: authorFallback,
          author_handle: null,
          title,
          body: rawBody,
          external_url: sanitizeListeningUrl(item.link),
          rating: null,
          published_at: publishedAt,
          sentiment: classified.sentiment,
          triage_source: 'rules',
          matched_keywords: classified.matchedKeywords,
          status: 'open',
          tainted: true,
          actor_origin: 'system',
          ai_grant_id: null,
          created_by: null,
          decided_by: null,
          decided_at: null,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .onConflict((oc) => oc.doNothing())
        .returning('id')
        .executeTakeFirst();

      if (!row) continue;
      inserted += 1;
      const alerted = await emitUrgentIfNeeded(ctx, {
        itemId: row.id,
        sourceId: source.id,
        platform: 'rss',
        itemKind: 'news',
        sentiment: classified.sentiment,
        isUrgent: classified.isUrgent,
        isNegativeOrUrgent: classified.isNegativeOrUrgent,
        spikeThreshold: source.spike_threshold,
      });
      if (alerted) urgent += 1;
    }

    const nextPaused = source.failures >= LISTENING_PAUSE_AFTER_FAILURES ? false : source.paused;
    await ctx.trx
      .updateTable('ludy_social.listening_source')
      .set({
        failures: 0,
        last_error: null,
        paused: nextPaused,
        last_checked_at: ctx.now,
        ...(inserted > 0 ? { last_event_at: ctx.now } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', source.id)
      .execute();

    ctx.audit({ source_id: source.id, ok: true, inserted, urgent });
    return { inserted, urgent, paused: nextPaused, error: null };
  },
});

// Scan recent owned inbound public comment/review messages from connected social channels.
// Strictly scans public `comment_thread` conversations (never private DMs or emails) and links conversation_id.
export const listeningOwnedScanRecord = defineCommand({
  name: 'social.listening.owned_scan_record',
  input: z.strictObject({
    sourceId: zId,
    allowPaused: z.boolean().optional(),
  }),
  // May emit social.listening.urgent_alert, which dispatches email/push notifications (plan §4.7).
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  target: (input) => ({ type: 'social.listening_source', id: input.sourceId }),
  handler: async (ctx, input): Promise<ListeningMonitorRunResult> => {
    const source = await ctx.trx
      .selectFrom('ludy_social.listening_source')
      .select(['id', 'kind', 'name', 'connection_ids', 'keywords', 'negative_keywords', 'spike_threshold', 'enabled', 'paused', 'last_checked_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.sourceId)
      .forNoKeyUpdate()
      .executeTakeFirst();

    if (!source || source.kind !== 'owned_mentions') {
      return { inserted: 0, urgent: 0, paused: false, error: null };
    }
    if (!input.allowPaused && (!source.enabled || source.paused)) {
      return { inserted: 0, urgent: 0, paused: source.paused, error: null };
    }

    const since = source.last_checked_at
      ? new Date(source.last_checked_at.getTime() - OWNED_SCAN_OVERLAP_MINUTES * 60_000)
      : new Date(ctx.now.getTime() - OWNED_SCAN_INITIAL_LOOKBACK_HOURS * 3_600_000);

    let msgQuery = ctx.trx
      .selectFrom('ludy_kernel.conversation_message as m')
      .innerJoin('ludy_kernel.conversation as c', (join) =>
        join.onRef('c.org_id', '=', 'm.org_id').onRef('c.id', '=', 'm.conversation_id'),
      )
      .innerJoin('ludy_kernel.channel_connection as ch', (join) =>
        join.onRef('ch.org_id', '=', 'c.org_id').onRef('ch.id', '=', 'c.channel_connection_id'),
      )
      .leftJoin('ludy_kernel.conversation_identity as ci', (join) =>
        join.onRef('ci.org_id', '=', 'm.org_id').on((eb) =>
          eb('ci.id', '=', sql<string>`COALESCE(m.author_identity_id, c.identity_id)`),
        ),
      )
      .select([
        'm.id as message_id',
        'm.conversation_id as conversation_id',
        'm.body as body',
        'm.sent_at as sent_at',
        'm.received_at as received_at',
        'c.subject as subject',
        'ch.provider as provider',
        'ci.display_name as author_name',
        'ci.external_user_id as author_handle',
      ])
      .where('m.org_id', '=', ctx.orgId)
      .where('c.kind', '=', 'comment_thread')
      .where('m.direction', '=', 'in')
      .where('m.author_kind', '=', 'contact')
      .where('m.hidden_at', 'is', null)
      .where('m.platform_removed_at', 'is', null)
      .where('ch.status', '<>', 'revoked')
      .where('m.received_at', '>=', since)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('ludy_social.listening_item as li')
              .select('li.id')
              .whereRef('li.org_id', '=', 'm.org_id')
              .where('li.source_id', '=', source.id)
              .where(sql<boolean>`li.external_id = 'owned:' || m.id::text`),
          ),
        ),
      );

    if (source.connection_ids.length > 0) {
      msgQuery = msgQuery.where('c.channel_connection_id', 'in', source.connection_ids);
    }

    const messages = await msgQuery
      .orderBy('m.received_at', 'asc')
      .orderBy('m.id', 'asc')
      .limit(OWNED_SCAN_RAW_LIMIT)
      .execute();

    const filterByKeywords = source.keywords.length > 0 || source.negative_keywords.length > 0;
    let inserted = 0;
    let urgent = 0;
    let stoppedEarly = false;
    let lastProcessedAt: Date | null = null;

    for (const msg of messages) {
      if (inserted >= LISTENING_ITEMS_PER_RUN) {
        stoppedEarly = true;
        break;
      }
      lastProcessedAt = msg.received_at;
      const body = msg.body.trim().slice(0, 4000);
      if (!body) continue;
      const title = msg.subject?.trim().slice(0, 300) || null;
      const classified = classifyListeningItem({
        title,
        body,
        keywords: source.keywords,
        negativeKeywords: source.negative_keywords,
      });
      if (filterByKeywords && classified.matchedKeywords.length === 0) continue;

      const candidateId = randomUUID();
      const row = await ctx.trx
        .insertInto('ludy_social.listening_item')
        .values({
          org_id: ctx.orgId,
          id: candidateId,
          source_id: source.id,
          ingest_channel: 'owned_scan',
          source_label: source.name,
          external_id: `owned:${msg.message_id}`,
          platform: msg.provider.slice(0, 64),
          item_kind: 'owned_comment',
          author_name: msg.author_name?.trim().slice(0, 160) || null,
          author_handle: msg.author_handle?.trim().slice(0, 160) || null,
          title,
          body,
          external_url: null,
          rating: null,
          published_at: msg.sent_at ?? msg.received_at ?? ctx.now,
          sentiment: classified.sentiment,
          triage_source: 'rules',
          matched_keywords: classified.matchedKeywords,
          status: 'open',
          conversation_id: msg.conversation_id,
          tainted: true,
          actor_origin: 'system',
          ai_grant_id: null,
          created_by: null,
          decided_by: null,
          decided_at: null,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .onConflict((oc) => oc.doNothing())
        .returning('id')
        .executeTakeFirst();

      if (!row) continue;
      inserted += 1;
      const alerted = await emitUrgentIfNeeded(ctx, {
        itemId: row.id,
        sourceId: source.id,
        platform: msg.provider.slice(0, 64),
        itemKind: 'owned_comment',
        sentiment: classified.sentiment,
        isUrgent: classified.isUrgent,
        isNegativeOrUrgent: classified.isNegativeOrUrgent,
        spikeThreshold: source.spike_threshold,
      });
      if (alerted) urgent += 1;
    }

    // When the batch was truncated by LISTENING_ITEMS_PER_RUN or OWNED_SCAN_RAW_LIMIT, advance the cursor only to
    // the newest message actually processed (oldest-first scan) so unprocessed newer messages are never skipped.
    // If all OWNED_SCAN_RAW_LIMIT rows in the window were filtered out (inserted === 0), advance past the overlap
    // window so the cursor moves forward and cannot stall on >200 non-matching messages inside 5 minutes.
    const rawTruncated = !stoppedEarly && messages.length >= OWNED_SCAN_RAW_LIMIT;
    const truncated = stoppedEarly || rawTruncated;
    const nextCheckedAt = truncated
      ? rawTruncated && inserted === 0 && lastProcessedAt
        ? new Date(Math.min(ctx.now.getTime(), lastProcessedAt.getTime() + OWNED_SCAN_OVERLAP_MINUTES * 60_000 + 1))
        : (lastProcessedAt ?? source.last_checked_at)
      : ctx.now;

    await ctx.trx
      .updateTable('ludy_social.listening_source')
      .set({
        failures: 0,
        last_error: null,
        last_checked_at: nextCheckedAt,
        ...(inserted > 0 ? { last_event_at: ctx.now } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', source.id)
      .execute();

    ctx.audit({ source_id: source.id, ok: true, inserted, urgent, truncated });
    return { inserted, urgent, paused: source.paused, error: null };
  },
});

export const listeningMonitorCommands = [listeningSourceRequestScan, listeningRssRecord, listeningOwnedScanRecord];
export const listeningMonitorQueries = [listeningSourceLoadForWorker];
