// SPDX-License-Identifier: AGPL-3.0-only
// Shared conversation erasure helpers (#3299, #4160, #8186): the one canonical delete path for erasing
// conversations, blanking sent answer-mail payloads, rejecting/blanking orphaned Engage proposals, and
// sweeping orphan identities. Used by both `conversations.ts` (retention purge, customer erase, Meta
// deletion callback, explicit channel erase) and `channels.ts` (automatic deletion on TikTok Shop
// disconnect) without introducing circular imports.
import { sql } from 'kysely';
import { DY_BUNDLE_SENTINEL_ITEMS_JSON, dyBundleConversationAdvisoryKey, dyBundlePartyEraseAdvisoryKey } from '@ludy/kernel-contract';
import { DomainError, type CommandContext } from '@ludy/kernel-runtime';

export const EMAIL_REPLY_SOURCE = 'kernel.conversation.reply';

/**
 * Acquires shared `crm.dy_bundle_party_erase` and locks any party rows referencing the given conversations
 * via `email_source_conversation_id` / `phone_source_conversation_id` in ascending id order BEFORE `crm.dy_bundle_conv`
 * and `DELETE FROM ludy_kernel.conversation` trigger ON DELETE SET NULL updates on `ludy_kernel.party`.
 */
export async function lockSourceConversationParties(ctx: CommandContext, conversationIds: readonly string[]): Promise<void> {
  const uniqueIds = [...new Set(conversationIds)];
  if (uniqueIds.length === 0) return;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended(${dyBundlePartyEraseAdvisoryKey(ctx.orgId)}, 0))`.execute(ctx.trx);
  await sql`
    SELECT p.id
    FROM ludy_kernel.party p
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND (
        p.email_source_conversation_id = ANY (${uniqueIds}::uuid[])
        OR p.phone_source_conversation_id = ANY (${uniqueIds}::uuid[])
      )
    ORDER BY p.id ASC
    FOR NO KEY UPDATE`.execute(ctx.trx);
}

/** Acquires transaction-scoped exclusive locks on `crm.dy_bundle_conv` in sorted conversation ID order before touching dy_action_bundle. */
export async function acquireDyBundleConvLocks(ctx: CommandContext, conversationIds: readonly string[]): Promise<void> {
  for (const convId of [...new Set(conversationIds)].sort()) {
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${dyBundleConversationAdvisoryKey(ctx.orgId, convId)}, 0))`.execute(ctx.trx);
  }
}

// Scrubs derived deal_inbound Dy action bundles whenever any source or context message in the thread is removed, purged, or edited (#9313).
export async function scrubRemovedInboundBundles(
  ctx: CommandContext,
  targets: { messageIds: readonly string[]; conversationIds?: readonly string[]; mode?: 'removed' | 'edited' },
): Promise<number> {
  const msgIds = [...new Set(targets.messageIds)];
  let convIds = [...new Set(targets.conversationIds ?? [])];
  const editedOnly = targets.mode === 'edited';
  if (msgIds.length === 0 && convIds.length === 0) return 0;
  if (convIds.length === 0 && msgIds.length > 0) {
    const inferred = await sql<{ conversation_id: string }>`
      SELECT DISTINCT conversation_id FROM ludy_crm.dy_action_bundle
      WHERE org_id = ${ctx.orgId}::uuid
        AND source_kind = 'deal_inbound'
        AND conversation_id IS NOT NULL
        AND (source_id = ANY(${msgIds}::uuid[]) OR context_message_ids && ${msgIds}::uuid[])`.execute(ctx.trx);
    convIds = inferred.rows.map((r) => r.conversation_id);
  }
  // Serialize against concurrent builtin and MCP deal_inbound bundle staging on these threads before locking rows.
  await acquireDyBundleConvLocks(ctx, convIds);
  const { rows: targetsRows } = await sql<{ id: string }>`
    SELECT id
    FROM ludy_crm.dy_action_bundle
    WHERE org_id = ${ctx.orgId}::uuid
      AND source_kind = 'deal_inbound'
      AND (
        (${msgIds.length > 0} AND (
          source_id = ANY(${msgIds}::uuid[])
          OR context_message_ids && ${msgIds}::uuid[]
        ))
        OR (${convIds.length > 0} AND conversation_id = ANY(${convIds}::uuid[]) AND (
          ${!editedOnly}
          OR (
            (origin = 'mcp' AND (status = 'pending' OR pg_catalog.cardinality(context_message_ids) = 0 OR source_version IS NULL))
            OR (status = 'pending' AND (pg_catalog.cardinality(context_message_ids) = 0 OR source_version IS NULL))
          )
        ))
      )
      AND (
        status = 'pending'
        OR items IS DISTINCT FROM ${DY_BUNDLE_SENTINEL_ITEMS_JSON}::jsonb
      )
    ORDER BY id
    FOR UPDATE`.execute(ctx.trx);
  if (targetsRows.length === 0) return 0;
  const targetIds = targetsRows.map((r) => r.id);
  await sql`
    UPDATE ludy_crm.dy_action_bundle
    SET items = ${DY_BUNDLE_SENTINEL_ITEMS_JSON}::jsonb,
        status = CASE WHEN status = 'pending' THEN 'dismissed' ELSE status END,
        decided_at = CASE WHEN status = 'pending' THEN ${ctx.now} ELSE decided_at END,
        updated_at = ${ctx.now}
    WHERE org_id = ${ctx.orgId}::uuid
      AND id = ANY(${targetIds}::uuid[])`.execute(ctx.trx);
  return targetIds.length;
}

// Invalidates pending deal_inbound Dy action bundles whose conversation just received a newer inbound customer message (#9313).
export async function scrubSupersededInboundBundles(
  ctx: CommandContext,
  targets: {
    cutoffByConversation: ReadonlyMap<string, Date | null>;
    excludingMessageIds?: readonly string[];
  },
): Promise<number> {
  if (targets.cutoffByConversation.size === 0) return 0;
  const entries = [...targets.cutoffByConversation.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const convIds = entries.map(([id]) => id);
  const cutoffs = entries.map(([, cutoff]) => (cutoff ? cutoff.toISOString() : null));
  const exclIds = [...new Set(targets.excludingMessageIds ?? [])];
  // Serialize against concurrent builtin and MCP deal_inbound bundle staging/approval before locking rows.
  await acquireDyBundleConvLocks(ctx, convIds);
  const { rows: targetRows } = await sql<{ id: string }>`
    SELECT b.id
    FROM ludy_crm.dy_action_bundle b
    JOIN ROWS FROM (pg_catalog.unnest(${convIds}::uuid[]), pg_catalog.unnest(${cutoffs}::timestamptz[])) AS t(conversation_id, cutoff_at)
      ON b.conversation_id = t.conversation_id
    WHERE b.org_id = ${ctx.orgId}::uuid
      AND b.source_kind = 'deal_inbound'
      AND b.status = 'pending'
      AND (t.cutoff_at IS NULL OR b.source_occurred_at < t.cutoff_at)
      ${
        exclIds.length > 0
          ? sql`AND NOT (b.source_id = ANY(${exclIds}::uuid[]))
                AND NOT (b.context_message_ids && ${exclIds}::uuid[])`
          : sql``
      }
    ORDER BY b.id
    FOR UPDATE OF b`.execute(ctx.trx);
  if (targetRows.length === 0) return 0;
  const targetIds = targetRows.map((r) => r.id);
  await sql`
    UPDATE ludy_crm.dy_action_bundle
    SET items = ${DY_BUNDLE_SENTINEL_ITEMS_JSON}::jsonb,
        status = 'dismissed',
        decided_at = ${ctx.now},
        updated_at = ${ctx.now}
    WHERE org_id = ${ctx.orgId}::uuid
      AND id = ANY(${targetIds}::uuid[])`.execute(ctx.trx);
  return targetIds.length;
}

// Blanks, rejects (a pending one) and audits the Engage proposals that name a conversation or a message the org no longer has; run after the deletes. Answers how many.
export async function eraseGoneProposals(ctx: CommandContext): Promise<number> {
  const { rows } = await sql<{ n: number }>`SELECT ludy_kernel.engage_proposal_erase_gone() AS n`.execute(ctx.trx);
  return rows[0]?.n ?? 0;
}

// Deletes pending FAQ suggestions derived from any erased, unsent, or edited conversation and clears sample_questions
// on any other rows referencing them so customer text never survives erasure, message removal, or edits (#12306).
export async function scrubFaqSuggestionsForConversations(
  ctx: CommandContext,
  conversationIds: readonly string[],
): Promise<void> {
  const uniqueIds = [...new Set(conversationIds)];
  if (uniqueIds.length === 0) return;
  await sql`
    DELETE FROM ludy_kernel.conversation_faq_suggestion
    WHERE org_id = ${ctx.orgId}::uuid
      AND status = 'pending'
      AND source_conversation_ids && ${uniqueIds}::uuid[]`.execute(ctx.trx);
  await sql`
    UPDATE ludy_kernel.conversation_faq_suggestion
    SET sample_questions = ARRAY[]::text[],
        source_conversation_ids = ARRAY[]::uuid[],
        updated_at = ${ctx.now}
    WHERE org_id = ${ctx.orgId}::uuid
      AND source_conversation_ids && ${uniqueIds}::uuid[]`.execute(ctx.trx);
}

// Deletes pending comment-automation suggestions derived from any erased, removed, or edited conversation and clears
// sample_comments on any decided rows referencing them so customer text never survives erasure (#12845).
export async function scrubCommentSuggestionsForConversations(
  ctx: CommandContext,
  conversationIds: readonly string[],
): Promise<void> {
  const uniqueIds = [...new Set(conversationIds)];
  if (uniqueIds.length === 0) return;
  await sql`
    DELETE FROM ludy_kernel.conversation_comment_suggestion
    WHERE org_id = ${ctx.orgId}::uuid
      AND status = 'pending'
      AND source_conversation_ids && ${uniqueIds}::uuid[]`.execute(ctx.trx);
  await sql`
    UPDATE ludy_kernel.conversation_comment_suggestion
    SET sample_comments = ARRAY[]::text[],
        source_conversation_ids = ARRAY[]::uuid[],
        updated_at = ${ctx.now}
    WHERE org_id = ${ctx.orgId}::uuid
      AND source_conversation_ids && ${uniqueIds}::uuid[]`.execute(ctx.trx);
}

export async function deleteThreads(
  ctx: CommandContext,
  filter: ReturnType<typeof sql>,
  prelockedYtIds?: ReadonlySet<string>,
  prelockedPartyConvs?: ReadonlySet<string>,
): Promise<{ threads: number; messages: number }> {
  // Lock only the affected YouTube connections FIRST with FOR NO KEY UPDATE (before touching mail_message / conversation /
  // conversation_message) so our lock order matches conversationHideRecord and ingestEvents (channel_connection -> conversation_message)
  // while remaining compatible with ingestEvents' FOR KEY SHARE and serializing hide_uncertain_pages scrubbing.
  let ytRows: Array<{ id: string }>;
  if (prelockedYtIds) {
    const affectedYt = await sql<{ id: string }>`
      SELECT DISTINCT cc.id
      FROM ludy_kernel.channel_connection cc
      JOIN ludy_kernel.conversation c
        ON c.org_id = cc.org_id AND c.channel_connection_id = cc.id
      WHERE cc.org_id = ${ctx.orgId}::uuid
        AND cc.provider = 'youtube'
        AND ${filter}`.execute(ctx.trx);
    for (const r of affectedYt.rows) {
      if (!prelockedYtIds.has(r.id)) {
        throw new DomainError('RETRY', 409, 'Thao tác đang trùng với cập nhật khác, hãy thử lại');
      }
    }
    ytRows = affectedYt.rows;
  } else {
    const lockedYt = await sql<{ id: string }>`
      SELECT cc.id
      FROM ludy_kernel.channel_connection cc
      WHERE cc.org_id = ${ctx.orgId}::uuid
        AND cc.provider = 'youtube'
        AND cc.id IN (
          SELECT DISTINCT c.channel_connection_id
          FROM ludy_kernel.conversation c
          WHERE c.org_id = ${ctx.orgId}::uuid AND ${filter}
        )
      ORDER BY cc.id
      FOR NO KEY UPDATE`.execute(ctx.trx);
    ytRows = lockedYt.rows;
  }
  const lockedTargetRows = await sql<{ id: string }>`
    SELECT c.id FROM ludy_kernel.conversation c
    WHERE c.org_id = ${ctx.orgId}::uuid AND ${filter}
    ORDER BY c.id
    FOR UPDATE OF c`.execute(ctx.trx);
  const lockedTargetIds = lockedTargetRows.rows.map((r) => r.id);
  if (lockedTargetIds.length === 0) {
    await eraseGoneProposals(ctx);
    return { threads: 0, messages: 0 };
  }
  // Lock child conversation_message and party source-conversation rows in canonical order BEFORE crm.dy_bundle_conv
  // so ON DELETE CASCADE / SET NULL match (conversation -> conversation_message -> crm.dy_bundle_party_erase -> party -> crm.dy_bundle_conv).
  await sql`
    SELECT m.id FROM ludy_kernel.conversation_message m
    WHERE m.org_id = ${ctx.orgId}::uuid
      AND m.conversation_id = ANY (${lockedTargetIds}::uuid[])
    ORDER BY m.id
    FOR UPDATE OF m`.execute(ctx.trx);
  const partyLockTargets = prelockedPartyConvs
    ? lockedTargetIds.filter((id) => !prelockedPartyConvs.has(id))
    : lockedTargetIds;
  if (partyLockTargets.length > 0) {
    await lockSourceConversationParties(ctx, partyLockTargets);
  }
  await acquireDyBundleConvLocks(ctx, lockedTargetIds);
  // The mails the org sent in answer on an email thread (#2439) carry the customer's address, their subject and the answer's text: all three are dropped
  // with the thread (the keyed hash stays, so a bounce still suppresses the address). A mail still queued then fails at send time with no address.
  await sql`
    UPDATE ludy_kernel.mail_message mm SET to_address = NULL, subject = NULL, payload = NULL
    WHERE mm.org_id = ${ctx.orgId}::uuid AND mm.source = ${EMAIL_REPLY_SOURCE} AND (mm.to_address IS NOT NULL OR mm.subject IS NOT NULL OR mm.payload IS NOT NULL)
      AND mm.source_id IN (SELECT m.id FROM ludy_kernel.conversation_message m JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
                           WHERE m.org_id = ${ctx.orgId}::uuid AND c.kind = 'email' AND c.id = ANY (${lockedTargetIds}::uuid[]))`.execute(ctx.trx);
  // Erase any website live chat visitor sessions tied to the conversations being erased (#12307, PDPL erasure).
  // Called BEFORE deleting ludy_kernel.conversation so even sessions not yet lazily bound via conversation_id
  // match on external_thread_id = 'web_chat:' || session.id and are deleted cleanly.
  await sql`SELECT ludy_kernel.web_chat_sessions_erase_for_conversations(${lockedTargetIds}::uuid[])`.execute(ctx.trx);
  const { rows } = await sql<{ threads: string; messages: string }>`
    WITH gone AS (DELETE FROM ludy_kernel.conversation c WHERE c.org_id = ${ctx.orgId}::uuid AND c.id = ANY (${lockedTargetIds}::uuid[]) RETURNING c.id)
    SELECT (SELECT count(*) FROM gone)::text AS threads,
           (SELECT count(*) FROM ludy_kernel.conversation_message m WHERE m.org_id = ${ctx.orgId}::uuid AND m.conversation_id IN (SELECT id FROM gone))::text AS messages`.execute(ctx.trx);
  const threads = Number(rows[0]?.threads ?? 0);
  const messages = Number(rows[0]?.messages ?? 0);
  await scrubFaqSuggestionsForConversations(ctx, lockedTargetIds);
  await scrubCommentSuggestionsForConversations(ctx, lockedTargetIds);
  if (threads > 0 && ytRows.length > 0) {
    const lockedIds = ytRows.map((r) => r.id);
    await sql`
      UPDATE ludy_kernel.channel_connection cc
      SET hide_uncertain_pages = pg_catalog.jsonb_strip_nulls(
        pg_catalog.jsonb_build_object(
          'heldPageToken', cc.hide_uncertain_pages->'heldPageToken',
          'preferTargets', cc.hide_uncertain_pages->'preferTargets',
          'targets', CASE
            WHEN pg_catalog.jsonb_typeof(cc.hide_uncertain_pages->'targets') = 'object' THEN (
              SELECT NULLIF(pg_catalog.jsonb_object_agg(kv.key, pg_catalog.to_jsonb(kv.value)), '{}'::jsonb)
              FROM pg_catalog.jsonb_each_text(cc.hide_uncertain_pages->'targets') kv
              WHERE (
                kv.key LIKE 'thread:%'
                AND EXISTS (
                  SELECT 1 FROM ludy_kernel.conversation c
                  WHERE c.org_id = cc.org_id
                    AND c.channel_connection_id = cc.id
                    AND c.external_thread_id = pg_catalog.substr(kv.key, 8)
                )
              ) OR (
                kv.key LIKE 'video:%'
                AND EXISTS (
                  SELECT 1 FROM ludy_kernel.conversation_message m
                  JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
                  WHERE m.org_id = cc.org_id
                    AND m.channel_connection_id = cc.id
                    AND m.hide_uncertain = true
                    AND m.kind = 'comment_thread'
                    AND m.direction = 'in'
                    AND m.external_message_id = c.external_thread_id
                    AND c.external_post_id = pg_catalog.substr(kv.key, 7)
                )
              )
            )
            ELSE NULL
          END,
          'deferredThreads', CASE
            WHEN pg_catalog.jsonb_typeof(cc.hide_uncertain_pages->'deferredThreads') = 'array' THEN (
              SELECT pg_catalog.jsonb_agg(elem)
              FROM pg_catalog.jsonb_array_elements(cc.hide_uncertain_pages->'deferredThreads') elem
              WHERE EXISTS (
                SELECT 1 FROM ludy_kernel.conversation c
                WHERE c.org_id = cc.org_id
                  AND c.channel_connection_id = cc.id
                  AND c.external_thread_id = elem->>'id'
              )
            )
            ELSE NULL
          END
        )
      )
      WHERE cc.org_id = ${ctx.orgId}::uuid
        AND cc.id = ANY (${lockedIds}::uuid[])
        AND (
          pg_catalog.jsonb_typeof(cc.hide_uncertain_pages->'targets') = 'object'
          OR pg_catalog.jsonb_typeof(cc.hide_uncertain_pages->'deferredThreads') = 'array'
        )`.execute(ctx.trx);
  }
  await eraseGoneProposals(ctx);
  return { threads, messages };
}

// Identities left with no thread: nothing the org holds names them any more.
export async function deleteOrphanIdentities(ctx: CommandContext): Promise<number> {
  const candidates = await sql<{ id: string }>`
    SELECT i.id FROM ludy_kernel.conversation_identity i
    WHERE i.org_id = ${ctx.orgId}::uuid AND i.erased_at IS NULL AND NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation c WHERE c.org_id = i.org_id AND c.identity_id = i.id)
      -- A person who only replied in other customers' threads is still named by what they wrote there.
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation_message m WHERE m.org_id = i.org_id AND m.author_identity_id = i.id)
    ORDER BY i.id
    FOR UPDATE OF i SKIP LOCKED`.execute(ctx.trx);
  if (candidates.rows.length === 0) return 0;
  const { rows } = await sql<{ n: string }>`
    WITH gone AS (
      DELETE FROM ludy_kernel.conversation_identity i
      WHERE i.org_id = ${ctx.orgId}::uuid AND i.id = ANY (${candidates.rows.map((r) => r.id)}::uuid[])
        AND NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation c WHERE c.org_id = i.org_id AND c.identity_id = i.id)
        AND NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation_message m WHERE m.org_id = i.org_id AND m.author_identity_id = i.id)
      RETURNING i.id)
    SELECT count(*)::text AS n FROM gone`.execute(ctx.trx);
  return Number(rows[0]?.n ?? 0);
}

// The one path that erases a connection's conversations: every thread of the connection (with its messages, notes, read marks, drafts and
// image rows, which go with their thread by foreign keys, and the answer mails' address, subject and body, which deleteThreads blanks), then
// the identities left with no thread. Idempotent: a second run finds nothing and returns zeros.
export async function eraseConnectionConversations(ctx: CommandContext, connectionId: string): Promise<{ threads: number; messages: number; identities: number }> {
  const conn = await ctx.trx
    .selectFrom('ludy_kernel.channel_connection')
    .select('provider')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', connectionId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  const erased = await deleteThreads(ctx, sql`c.channel_connection_id = ${connectionId}::uuid`);
  if (conn?.provider === 'youtube') {
    await ctx.trx
      .updateTable('ludy_kernel.channel_connection')
      .set({ hide_uncertain_cursor: null, hide_uncertain_pages: '{}' })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', connectionId)
      .execute();
  }
  const identities = await deleteOrphanIdentities(ctx);
  return { ...erased, identities };
}
