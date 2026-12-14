// SPDX-License-Identifier: AGPL-3.0-only
// Lightweight aggregate report for human-approved AI reply-draft value (#7951).
// Runs inside the caller's tenant transaction so conversation/draft RLS scopes every number to the
// channels and conversation kinds the caller may read. Never reads or returns message text or PII.
// AI cost context from ludy_kernel.org_usage is management data and is shown only to owners and admins.
import { sql } from 'kysely';
import {
  CONVERSATION_DRAFT_OUTCOMES_MIN_SAMPLE,
  CONVERSATION_REPLY_ACTIVE_MS_MAX,
  computeDraftOutcomeComparison,
  ratePct,
  zConversationDraftOutcomesInput,
  type ConversationDraftOutcomes,
  type DraftOutcomeGroupRow,
  type DraftOutcomeTimingStats,
} from '@ludy/kernel-contract';
import { defineQuery, type QueryDef } from '@ludy/kernel-runtime';
import { MEMBER_ROLES } from '@ludy/db';
import { money } from '@ludy/l10n-vn';

const ALL = [...MEMBER_ROLES];

interface ReplyAggRow {
  g_provider: number;
  g_intent: number;
  provider: string | null;
  intent_key: string | null;
  total_replies: number;
  ai_assisted_replies: number;
  saved_reply_replies: number;
  manual_replies: number;
  unattributed_replies: number;
  ai_timed_count: number;
  ai_median_active_ms: number | null;
  ai_avg_active_ms: number | null;
  ai_median_elapsed_ms: number | null;
  ai_avg_elapsed_ms: number | null;
  manual_timed_count: number;
  manual_median_active_ms: number | null;
  manual_avg_active_ms: number | null;
  manual_median_elapsed_ms: number | null;
  manual_avg_elapsed_ms: number | null;
}

interface DraftAggRow {
  g_provider: number;
  g_intent: number;
  provider: string | null;
  intent_key: string | null;
  written: number;
  used: number;
  unchanged: number;
  minor_edit: number;
  major_edit: number;
  discarded_dismissed: number;
  discarded_manual_reply: number;
  retried: number;
  stale: number;
  system_none: number;
}

const EMPTY_TIMING: DraftOutcomeTimingStats = {
  count: 0,
  medianActiveMs: null,
  avgActiveMs: null,
  medianElapsedMs: null,
  avgElapsedMs: null,
};

function toAiTiming(row: ReplyAggRow | undefined): DraftOutcomeTimingStats {
  if (!row) return EMPTY_TIMING;
  return {
    count: row.ai_timed_count,
    medianActiveMs: row.ai_median_active_ms,
    avgActiveMs: row.ai_avg_active_ms,
    medianElapsedMs: row.ai_median_elapsed_ms,
    avgElapsedMs: row.ai_avg_elapsed_ms,
  };
}

function toManualTiming(row: ReplyAggRow | undefined): DraftOutcomeTimingStats {
  if (!row) return EMPTY_TIMING;
  return {
    count: row.manual_timed_count,
    medianActiveMs: row.manual_median_active_ms,
    avgActiveMs: row.manual_avg_active_ms,
    medianElapsedMs: row.manual_median_elapsed_ms,
    avgElapsedMs: row.manual_avg_elapsed_ms,
  };
}

function buildGroupRows(
  replyMap: ReadonlyMap<string, ReplyAggRow>,
  draftMap: ReadonlyMap<string, DraftAggRow>,
): DraftOutcomeGroupRow[] {
  const keys = new Set<string>([...replyMap.keys(), ...draftMap.keys()]);
  const rows: DraftOutcomeGroupRow[] = [];
  for (const key of keys) {
    const r = replyMap.get(key);
    const d = draftMap.get(key);
    const totalReplies = r?.total_replies ?? 0;
    const aiAssistedReplies = r?.ai_assisted_replies ?? 0;
    const savedReplyReplies = r?.saved_reply_replies ?? 0;
    const manualReplies = r?.manual_replies ?? 0;
    const writtenDrafts = d?.written ?? 0;
    const usedDrafts = d?.used ?? 0;
    const unchanged = d?.unchanged ?? 0;
    const minorEdit = d?.minor_edit ?? 0;
    const majorEdit = d?.major_edit ?? 0;
    const discarded = (d?.discarded_dismissed ?? 0) + (d?.discarded_manual_reply ?? 0);
    const retried = d?.retried ?? 0;
    const stale = d?.stale ?? 0;
    const decided = usedDrafts + discarded + retried;
    rows.push({
      key,
      totalReplies,
      aiAssistedReplies,
      savedReplyReplies,
      manualReplies,
      coveragePct: ratePct(aiAssistedReplies, totalReplies),
      writtenDrafts,
      usedDrafts,
      unchanged,
      minorEdit,
      majorEdit,
      discarded,
      retried,
      stale,
      useRatePct: ratePct(usedDrafts, decided),
      retryRatePct: ratePct(retried, writtenDrafts),
      comparison: computeDraftOutcomeComparison(toAiTiming(r), toManualTiming(r), CONVERSATION_DRAFT_OUTCOMES_MIN_SAMPLE),
    });
  }
  return rows.sort((a, b) => b.totalReplies - a.totalReplies || b.writtenDrafts - a.writtenDrafts || a.key.localeCompare(b.key));
}

export const conversationDraftOutcomes: QueryDef<any, ConversationDraftOutcomes> = defineQuery({
  name: 'kernel.conversation.draft_outcomes',
  input: zConversationDraftOutcomesInput,
  access: ALL,
  handler: async (ctx, input): Promise<ConversationDraftOutcomes> => {
    const days = input.days;
    const providerFilter = input.provider ?? null;
    const windowRes = await sql<{ window_from: Date; window_to: Date }>`
      SELECT
        pg_catalog.now() - pg_catalog.make_interval(days => ${days}::int) AS window_from,
        pg_catalog.now() AS window_to`.execute(ctx.trx);
    const win = windowRes.rows[0];
    if (!win) throw new Error('draft_outcomes window query returned no row');
    const windowFrom = win.window_from;
    const windowTo = win.window_to;

    // 1. Available providers in the window (unfiltered by providerFilter, scoped by RLS).
    const providersRes = await sql<{ provider: string }>`
      SELECT DISTINCT provider FROM (
        SELECT ch.provider
        FROM ludy_kernel.conversation_message m
        JOIN ludy_kernel.channel_connection ch
          ON ch.org_id = m.org_id AND ch.id = m.channel_connection_id
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND m.direction = 'out'
          AND m.author_kind = 'member'
          AND NOT m.is_auto_reply
          AND m.template_kind IS NULL
          AND m.sent_at >= ${windowFrom}::timestamptz
          AND m.sent_at <= ${windowTo}::timestamptz
        UNION
        SELECT ch.provider
        FROM ludy_kernel.conversation_draft d
        JOIN ludy_kernel.channel_connection ch
          ON ch.org_id = d.org_id AND ch.id = d.channel_connection_id
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND d.decided_at IS NOT NULL
          AND d.decided_at >= ${windowFrom}::timestamptz
          AND d.decided_at <= ${windowTo}::timestamptz
      ) p
      ORDER BY provider`.execute(ctx.trx);
    const availableProviders = providersRes.rows.map((r) => r.provider);

    // 2. Human-sent member replies (total, by channel, and by applied conversation intent).
    const repliesRes = await sql<ReplyAggRow>`
      SELECT
        GROUPING(ch.provider)::int AS g_provider,
        GROUPING(COALESCE(c.intent, 'unclassified'))::int AS g_intent,
        ch.provider,
        COALESCE(c.intent, 'unclassified') AS intent_key,
        pg_catalog.count(*)::int AS total_replies,
        pg_catalog.count(*) FILTER (WHERE m.reply_assist_mode = 'ai_draft')::int AS ai_assisted_replies,
        pg_catalog.count(*) FILTER (WHERE m.reply_assist_mode = 'saved_reply')::int AS saved_reply_replies,
        pg_catalog.count(*) FILTER (WHERE m.reply_assist_mode = 'manual')::int AS manual_replies,
        pg_catalog.count(*) FILTER (WHERE m.reply_assist_mode IS NULL)::int AS unattributed_replies,
        pg_catalog.count(*) FILTER (WHERE m.reply_assist_mode = 'ai_draft' AND m.reply_active_ms IS NOT NULL)::int AS ai_timed_count,
        pg_catalog.round((pg_catalog.percentile_cont(0.5::double precision) WITHIN GROUP (ORDER BY m.reply_active_ms::double precision)
          FILTER (WHERE m.reply_assist_mode = 'ai_draft' AND m.reply_active_ms IS NOT NULL))::numeric)::int AS ai_median_active_ms,
        pg_catalog.round(pg_catalog.avg(m.reply_active_ms)
          FILTER (WHERE m.reply_assist_mode = 'ai_draft' AND m.reply_active_ms IS NOT NULL))::int AS ai_avg_active_ms,
        pg_catalog.round((pg_catalog.percentile_cont(0.5::double precision) WITHIN GROUP (ORDER BY m.reply_elapsed_ms::double precision)
          FILTER (WHERE m.reply_assist_mode = 'ai_draft' AND m.reply_elapsed_ms IS NOT NULL))::numeric)::int AS ai_median_elapsed_ms,
        pg_catalog.round(pg_catalog.avg(m.reply_elapsed_ms)
          FILTER (WHERE m.reply_assist_mode = 'ai_draft' AND m.reply_elapsed_ms IS NOT NULL))::int AS ai_avg_elapsed_ms,
        pg_catalog.count(*) FILTER (WHERE m.reply_assist_mode = 'manual' AND m.reply_active_ms IS NOT NULL)::int AS manual_timed_count,
        pg_catalog.round((pg_catalog.percentile_cont(0.5::double precision) WITHIN GROUP (ORDER BY m.reply_active_ms::double precision)
          FILTER (WHERE m.reply_assist_mode = 'manual' AND m.reply_active_ms IS NOT NULL))::numeric)::int AS manual_median_active_ms,
        pg_catalog.round(pg_catalog.avg(m.reply_active_ms)
          FILTER (WHERE m.reply_assist_mode = 'manual' AND m.reply_active_ms IS NOT NULL))::int AS manual_avg_active_ms,
        pg_catalog.round((pg_catalog.percentile_cont(0.5::double precision) WITHIN GROUP (ORDER BY m.reply_elapsed_ms::double precision)
          FILTER (WHERE m.reply_assist_mode = 'manual' AND m.reply_elapsed_ms IS NOT NULL))::numeric)::int AS manual_median_elapsed_ms,
        pg_catalog.round(pg_catalog.avg(m.reply_elapsed_ms)
          FILTER (WHERE m.reply_assist_mode = 'manual' AND m.reply_elapsed_ms IS NOT NULL))::int AS manual_avg_elapsed_ms
      FROM ludy_kernel.conversation_message m
      JOIN ludy_kernel.conversation c
        ON c.org_id = m.org_id AND c.id = m.conversation_id
      JOIN ludy_kernel.channel_connection ch
        ON ch.org_id = m.org_id AND ch.id = m.channel_connection_id
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.direction = 'out'
        AND m.author_kind = 'member'
        AND NOT m.is_auto_reply
        AND m.template_kind IS NULL
        AND m.sent_at >= ${windowFrom}::timestamptz
        AND m.sent_at <= ${windowTo}::timestamptz
        AND (${providerFilter}::text IS NULL OR ch.provider = ${providerFilter}::text)
      GROUP BY GROUPING SETS ((), (ch.provider), (COALESCE(c.intent, 'unclassified')))`.execute(ctx.trx);

    // 3. Decided AI reply drafts (total, by channel, and by applied conversation intent).
    const draftsRes = await sql<DraftAggRow>`
      SELECT
        GROUPING(ch.provider)::int AS g_provider,
        GROUPING(COALESCE(c.intent, 'unclassified'))::int AS g_intent,
        ch.provider,
        COALESCE(c.intent, 'unclassified') AS intent_key,
        pg_catalog.count(*) FILTER (WHERE d.written_at IS NOT NULL)::int AS written,
        pg_catalog.count(*) FILTER (WHERE d.state = 'used')::int AS used,
        pg_catalog.count(*) FILTER (
          WHERE d.state = 'used'
            AND COALESCE(
              d.edit_band,
              CASE
                WHEN d.edit_size = 0 THEN 'unchanged'
                WHEN d.edit_size * 4 <= GREATEST(d.draft_length, d.final_length, 1) THEN 'minor_edit'
                ELSE 'major_edit'
              END
            ) = 'unchanged'
        )::int AS unchanged,
        pg_catalog.count(*) FILTER (
          WHERE d.state = 'used'
            AND COALESCE(
              d.edit_band,
              CASE
                WHEN d.edit_size = 0 THEN 'unchanged'
                WHEN d.edit_size * 4 <= GREATEST(d.draft_length, d.final_length, 1) THEN 'minor_edit'
                ELSE 'major_edit'
              END
            ) = 'minor_edit'
        )::int AS minor_edit,
        pg_catalog.count(*) FILTER (
          WHERE d.state = 'used'
            AND COALESCE(
              d.edit_band,
              CASE
                WHEN d.edit_size = 0 THEN 'unchanged'
                WHEN d.edit_size * 4 <= GREATEST(d.draft_length, d.final_length, 1) THEN 'minor_edit'
                ELSE 'major_edit'
              END
            ) = 'major_edit'
        )::int AS major_edit,
        pg_catalog.count(*) FILTER (
          WHERE d.state = 'discarded' AND d.written_at IS NOT NULL
            AND (d.discard_reason = 'dismissed' OR d.discard_reason IS NULL)
        )::int AS discarded_dismissed,
        pg_catalog.count(*) FILTER (
          WHERE d.state = 'discarded' AND d.written_at IS NOT NULL
            AND d.discard_reason = 'manual_reply'
        )::int AS discarded_manual_reply,
        pg_catalog.count(*) FILTER (
          WHERE d.state = 'discarded' AND d.written_at IS NOT NULL
            AND d.discard_reason = 'retried'
        )::int AS retried,
        pg_catalog.count(*) FILTER (
          WHERE d.state = 'stale' AND d.written_at IS NOT NULL
        )::int AS stale,
        pg_catalog.count(*) FILTER (
          WHERE d.state = 'discarded' AND d.discard_reason = 'system_none'
        )::int AS system_none
      FROM ludy_kernel.conversation_draft d
      JOIN ludy_kernel.conversation c
        ON c.org_id = d.org_id AND c.id = d.conversation_id
      JOIN ludy_kernel.channel_connection ch
        ON ch.org_id = d.org_id AND ch.id = d.channel_connection_id
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND d.decided_at IS NOT NULL
        AND d.decided_at >= ${windowFrom}::timestamptz
        AND d.decided_at <= ${windowTo}::timestamptz
        AND (${providerFilter}::text IS NULL OR ch.provider = ${providerFilter}::text)
      GROUP BY GROUPING SETS ((), (ch.provider), (COALESCE(c.intent, 'unclassified')))`.execute(ctx.trx);

    let replyTotal: ReplyAggRow | undefined;
    const replyByChannel = new Map<string, ReplyAggRow>();
    const replyByIntent = new Map<string, ReplyAggRow>();
    for (const row of repliesRes.rows) {
      if (row.g_provider === 1 && row.g_intent === 1) replyTotal = row;
      else if (row.g_provider === 0 && row.provider !== null) replyByChannel.set(row.provider, row);
      else if (row.g_intent === 0 && row.intent_key !== null) replyByIntent.set(row.intent_key, row);
    }

    let draftTotal: DraftAggRow | undefined;
    const draftByChannel = new Map<string, DraftAggRow>();
    const draftByIntent = new Map<string, DraftAggRow>();
    for (const row of draftsRes.rows) {
      if (row.g_provider === 1 && row.g_intent === 1) draftTotal = row;
      else if (row.g_provider === 0 && row.provider !== null) draftByChannel.set(row.provider, row);
      else if (row.g_intent === 0 && row.intent_key !== null) draftByIntent.set(row.intent_key, row);
    }

    const totalReplies = replyTotal?.total_replies ?? 0;
    const aiAssistedReplies = replyTotal?.ai_assisted_replies ?? 0;
    const savedReplyReplies = replyTotal?.saved_reply_replies ?? 0;
    const manualReplies = replyTotal?.manual_replies ?? 0;
    const unattributedReplies = replyTotal?.unattributed_replies ?? 0;

    const written = draftTotal?.written ?? 0;
    const used = draftTotal?.used ?? 0;
    const unchanged = draftTotal?.unchanged ?? 0;
    const minorEdit = draftTotal?.minor_edit ?? 0;
    const majorEdit = draftTotal?.major_edit ?? 0;
    const discardedDismissed = draftTotal?.discarded_dismissed ?? 0;
    const discardedManualReply = draftTotal?.discarded_manual_reply ?? 0;
    const retried = draftTotal?.retried ?? 0;
    const stale = draftTotal?.stale ?? 0;
    const systemNone = draftTotal?.system_none ?? 0;
    const decided = used + discardedDismissed + discardedManualReply + retried;

    const timing = computeDraftOutcomeComparison(toAiTiming(replyTotal), toManualTiming(replyTotal), CONVERSATION_DRAFT_OUTCOMES_MIN_SAMPLE);

    // 4. Org-wide AI cost context for conversation.draft (owners and admins only, NUMERIC -> decimal string).
    const costVisible = ctx.role === 'owner' || ctx.role === 'admin';
    let aiCost: ConversationDraftOutcomes['aiCost'] = {
      costVisible: false,
      calls: null,
      inputTokens: null,
      outputTokens: null,
      totalCost: null,
      costPerUsedDraft: null,
    };
    if (costVisible) {
      const costRes = await sql<{
        calls: number;
        input_tokens: string;
        output_tokens: string;
        total_cost: string;
      }>`
        SELECT
          pg_catalog.count(*)::int AS calls,
          COALESCE(pg_catalog.sum(u.input_tokens), 0)::text AS input_tokens,
          COALESCE(pg_catalog.sum(u.output_tokens), 0)::text AS output_tokens,
          COALESCE(pg_catalog.sum(u.amount), 0)::text AS total_cost
        FROM ludy_kernel.org_usage u
        WHERE u.org_id = ${ctx.orgId}::uuid
          AND u.metric = 'ai_cost'
          AND u.feature = 'conversation.draft'
          AND u.created_at >= ${windowFrom}::timestamptz
          AND u.created_at <= ${windowTo}::timestamptz`.execute(ctx.trx);
      const cRow = costRes.rows[0];
      const totalCost = cRow ? money(cRow.total_cost).toFixed(6) : '0.000000';
      // Never divide org-wide AI cost by a single channel's subset of used drafts when filtered by provider.
      const costPerUsedDraft = providerFilter === null && used > 0 ? money(totalCost).div(used).toFixed(6) : null;
      aiCost = {
        costVisible: true,
        calls: cRow?.calls ?? 0,
        inputTokens: Number(cRow?.input_tokens ?? 0),
        outputTokens: Number(cRow?.output_tokens ?? 0),
        totalCost,
        costPerUsedDraft,
      };
    }

    return {
      days,
      from: windowFrom.toISOString(),
      to: windowTo.toISOString(),
      providerFilter,
      availableProviders,
      totals: {
        totalReplies,
        aiAssistedReplies,
        savedReplyReplies,
        manualReplies,
        unattributedReplies,
        coveragePct: ratePct(aiAssistedReplies, totalReplies),
      },
      drafts: {
        written,
        decided,
        used,
        unchanged,
        minorEdit,
        majorEdit,
        discardedDismissed,
        discardedManualReply,
        retried,
        stale,
        systemNone,
        useRatePct: ratePct(used, decided),
        retryRatePct: ratePct(retried, written),
      },
      timing,
      byChannel: buildGroupRows(replyByChannel, draftByChannel),
      byIntent: buildGroupRows(replyByIntent, draftByIntent),
      aiCost,
      meta: {
        minSampleSize: CONVERSATION_DRAFT_OUTCOMES_MIN_SAMPLE,
        activeCapMs: CONVERSATION_REPLY_ACTIVE_MS_MAX,
        humanApprovedOnly: true,
        lowSample: !timing.comparable,
      },
    };
  },
});
