// SPDX-License-Identifier: AGPL-3.0-only
// Zero-cost deterministic gate for event-driven Dy pre-staged action bundles (#9313).
// Performs zero LLM calls: verifies open deal linkage, canonical un-erased verified contact,
// deterministic auto-reply/newsletter/bulk/noreply filters, per-deal/per-conversation 10-minute
// debounce & cooldown, org AI kill switch, and AiMeter CRM monthly budget before queueing AI generation.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  DY_BUNDLE_DEBOUNCE_MINUTES,
  DY_BUNDLE_SOURCE_KINDS,
  hasAutoReplyHeaders,
  plainLine,
  zDyBundleFacts,
  zId,
  type DyBundleFacts,
  type DyBundleSourceKind,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { computeInboundSourceVersion } from '@ludy/kernel';
import { ERASED_PARTY_NAME } from './hygiene.ts';
import { loadRepStyleForUser } from './rep-style.ts';

const DY_GATE_MESSAGES_MAX = 5;
const DY_GATE_MESSAGE_CHARS = 400;

export interface DyInboundFilterInput {
  isAutoReply?: boolean;
  fromBot?: boolean;
  headers?: ReadonlyArray<{ key: string; value: string }>;
  senderAddress?: string | null;
}

const NOREPLY_LOCAL_RE =
  /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|donotreply|mailer[-_.]?daemon|postmaster|bounces?|notifications?|auto[-_.]?reply|autoreply|automated)(?:[+._-]|$)/i;

/** Deterministic email/message auto-reply, bulk newsletter, bot, and no-reply sender gate. */
export function dyInboundAutoFilter(input: DyInboundFilterInput): boolean {
  if (input.isAutoReply === true || input.fromBot === true) return true;
  if (input.headers) {
    if (hasAutoReplyHeaders(input.headers)) return true;
    const values = (name: string): string[] =>
      input.headers!
        .filter((h) => h.key.toLowerCase() === name)
        .map((h) => h.value.trim().toLowerCase());
    if (['list-id', 'list-unsubscribe', 'x-autoreply', 'x-autorespond'].some((n) => values(n).length > 0)) {
      return true;
    }
  }
  if (input.senderAddress) {
    const local = input.senderAddress.trim().split('@')[0] ?? '';
    if (local !== '' && NOREPLY_LOCAL_RE.test(local)) return true;
  }
  return false;
}

const zMeetingInput = z.strictObject({
  sourceKind: z.literal('meeting_published'),
  meetingId: zId,
  sourceOccurredAt: z.iso.datetime({ offset: true }),
  dealIds: z.array(zId).max(20),
  title: z.string().max(400),
  heldOn: z.iso.date(),
  summary: z.string().max(4000),
  decisions: z.array(z.string().max(1000)).max(20),
  actionItems: z.array(z.string().max(1000)).max(20),
  minutesVersion: z.string().min(1).max(128).optional(),
});

const zInboundInput = z.strictObject({
  sourceKind: z.literal('deal_inbound'),
  conversationId: zId,
  messageId: zId,
  kind: z.enum(['email', 'direct', 'comment_thread', 'lead']),
  provider: z.string().min(1).max(60),
  partyId: zId.nullable(),
  occurredAt: z.iso.datetime({ offset: true }),
  isAutoReply: z.boolean(),
  fromBot: z.boolean(),
  senderVerified: z.boolean(),
  isHistorySync: z.boolean(),
});

export const zDyBundleEvalInput = z.union([zMeetingInput, zInboundInput]);
export type DyBundleEvalInput = z.infer<typeof zDyBundleEvalInput>;

export interface DyBundleEvalCandidate {
  bundleKey: string;
  sourceKind: DyBundleSourceKind;
  sourceId: string;
  sourceOccurredAt: string;
  dealId: string;
  partyId: string;
  conversationId: string | null;
  contextMessageIds: string[];
  sourceVersion: string | null;
  facts: DyBundleFacts;
}

export interface DyBundleEvalResult {
  outcome: 'ready' | 'skip';
  skipReason: string | null;
  aiAllowed: boolean;
  candidates: DyBundleEvalCandidate[];
  externalWakeCandidate: {
    conversationId: string;
    messageId: string;
    kind: 'email' | 'direct';
    occurredAt: string;
    unansweredSince: string;
    hasOutboundReply: boolean;
    hasPriorInboundInRun: boolean;
  } | null;
}

export const zDyBundleGenerateSourceInput = z.strictObject({
  bundleKey: z.string().min(1).max(200),
  sourceKind: z.enum(DY_BUNDLE_SOURCE_KINDS),
  sourceId: zId,
  dealId: zId,
  partyId: zId,
  conversationId: zId.nullable(),
  sourceOccurredAt: z.iso.datetime({ offset: true }),
  minutesVersion: z.string().min(1).max(128).optional(),
  meeting: z
    .strictObject({
      title: z.string().max(400),
      heldOn: z.iso.date(),
      summary: z.string().max(4000),
      decisions: z.array(z.string().max(1000)).max(20),
      actionItems: z.array(z.string().max(1000)).max(20),
    })
    .nullable()
    .optional(),
});

export interface DyBundleGenerateSourceResult {
  ready: boolean;
  skipReason: string | null;
  aiAllowed: boolean;
  partyId: string | null;
  contextMessageIds: string[];
  sourceVersion: string | null;
  facts: DyBundleFacts | null;
}

interface DealRow {
  id: string;
  title: string;
  stage_name: string;
  amount: string | null;
  currency: string;
  expected_close: string | null;
  canonical_party_id: string;
  contact_name: string;
  source_conversation_id: string | null;
  rep_user_id: string | null;
}

async function isAiGateOpen(ctx: QueryContext, sourceKind: DyBundleSourceKind): Promise<boolean> {
  const { rows } = await sql<{ blocked: boolean }>`
    SELECT (
      ludy_kernel.global_kill_switch_on('ai')
      OR EXISTS (
        SELECT 1 FROM ludy_kernel.kill_switch k
        WHERE k.org_id = ${ctx.orgId}::uuid
          AND k.released_at IS NULL
          AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'crm'))
      )
      ${
        sourceKind === 'deal_inbound'
          ? sql`OR NOT coalesce((SELECT cs.auto_draft FROM ludy_kernel.conversation_setting cs WHERE cs.org_id = ${ctx.orgId}::uuid), true)`
          : sql``
      }
      OR ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'crm', NULL::uuid)
    ) AS blocked`.execute(ctx.trx);
  return rows[0]?.blocked !== true;
}

async function isDebounced(
  ctx: QueryContext,
  params: {
    bundleKey: string;
    dealId: string;
    sourceKind: DyBundleSourceKind;
    conversationId: string | null;
    minutesVersion?: string | null;
  },
): Promise<boolean> {
  const { rows } = await sql<{ hit: boolean }>`
    SELECT (
      EXISTS (
        SELECT 1
        FROM ludy_crm.dy_action_bundle b
        WHERE b.org_id = ${ctx.orgId}::uuid
          AND (
            b.idempotency_key = ${params.bundleKey}
            OR (
              b.origin = 'builtin'
              AND b.deal_id = ${params.dealId}::uuid
              AND b.source_kind = ${params.sourceKind}
              AND NOT (b.source_kind = 'meeting_published' AND b.status = 'dismissed' AND b.decided_by IS NULL)
              AND b.created_at >= pg_catalog.now() - pg_catalog.make_interval(mins => ${DY_BUNDLE_DEBOUNCE_MINUTES}::int)
            )
            ${
              params.conversationId
                ? sql`OR (
                    b.origin = 'builtin'
                    AND b.conversation_id = ${params.conversationId}::uuid
                    AND b.source_kind = 'deal_inbound'
                    AND b.created_at >= pg_catalog.now() - pg_catalog.make_interval(mins => ${DY_BUNDLE_DEBOUNCE_MINUTES}::int)
                  )`
                : sql``
            }
          )
      )
      OR EXISTS (
        SELECT 1
        FROM ludy_kernel.outbox_event e
        WHERE e.org_id = ${ctx.orgId}::uuid
          AND e.type = 'crm.dy_bundle.generate_requested'
          AND e.created_at >= pg_catalog.now() - pg_catalog.make_interval(mins => ${DY_BUNDLE_DEBOUNCE_MINUTES}::int)
          AND (
            e.payload ->> 'bundleKey' = ${params.bundleKey}
            OR (
              e.payload ->> 'dealId' = ${params.dealId}
              AND e.payload ->> 'sourceKind' = ${params.sourceKind}
              ${
                params.sourceKind === 'meeting_published' && params.minutesVersion
                  ? sql`AND (e.payload ->> 'minutesVersion') IS NOT DISTINCT FROM ${params.minutesVersion}`
                  : sql``
              }
            )
            ${
              params.conversationId
                ? sql`OR (
                    e.payload ->> 'sourceKind' = 'deal_inbound'
                    AND e.payload ->> 'conversationId' = ${params.conversationId}
                  )`
                : sql``
            }
          )
      )
    ) AS hit`.execute(ctx.trx);
  return rows[0]?.hit === true;
}

async function latestQuoteForDeal(
  ctx: QueryContext,
  dealId: string,
  canonicalPartyId: string,
): Promise<DyBundleFacts['quote']> {
  const { rows } = await sql<{
    number: string;
    revision: number;
    total: string;
    currency: string;
    valid_until: string;
  }>`
    SELECT q.number, q.revision, q.total::text AS total, q.currency, q.valid_until::text AS valid_until
    FROM ludy_crm.quote q
    JOIN ludy_kernel.party qp ON qp.org_id = q.org_id AND qp.id = q.party_id
    WHERE q.org_id = ${ctx.orgId}::uuid
      AND q.deal_id = ${dealId}::uuid
      AND coalesce(qp.duplicate_of, qp.id) = ${canonicalPartyId}::uuid
      AND q.number IS NOT NULL
      AND q.status IN ('sent', 'accepted', 'declined')
    ORDER BY coalesce(q.sent_at, q.created_at) DESC, q.id DESC
    LIMIT 1`.execute(ctx.trx);
  const q = rows[0];
  if (!q) return null;
  return {
    label: q.revision > 1 ? `${q.number} (lần ${q.revision})` : q.number,
    total: q.total,
    currency: q.currency.trim().toUpperCase(),
    validUntil: q.valid_until,
  };
}

async function verifiedDealSourceConversation(
  ctx: QueryContext,
  partyId: string,
  conversationId: string | null,
): Promise<string | null> {
  if (!conversationId) return null;
  const { rows } = await sql<{ id: string }>`
    SELECT c.id
    FROM ludy_kernel.conversation c
    JOIN ludy_kernel.party p ON p.org_id = c.org_id AND p.id = c.party_id
    WHERE c.org_id = ${ctx.orgId}::uuid
      AND c.id = ${conversationId}::uuid
      AND coalesce(p.duplicate_of, p.id) = ${partyId}::uuid
      AND p.erased_at IS NULL
      AND p.name <> ${ERASED_PARTY_NAME}
      AND c.kind IN ('email', 'direct')
      AND c.status <> 'resolved'
      AND c.intent IS DISTINCT FROM 'spam'
      AND c.sender_unverified IS FALSE
    LIMIT 1`.execute(ctx.trx);
  return rows[0]?.id ?? null;
}

async function latestConversationForParty(ctx: QueryContext, partyId: string): Promise<string | null> {
  const { rows } = await sql<{ id: string }>`
    SELECT c.id
    FROM ludy_kernel.conversation c
    JOIN ludy_kernel.party p ON p.org_id = c.org_id AND p.id = c.party_id
    WHERE c.org_id = ${ctx.orgId}::uuid
      AND coalesce(p.duplicate_of, p.id) = ${partyId}::uuid
      AND p.erased_at IS NULL
      AND p.name <> ${ERASED_PARTY_NAME}
      AND c.kind IN ('email', 'direct')
      AND c.status <> 'resolved'
      AND c.intent IS DISTINCT FROM 'spam'
      AND c.sender_unverified IS FALSE
    ORDER BY coalesce(c.last_inbound_at, c.last_message_at, c.created_at) DESC, c.id DESC
    LIMIT 1`.execute(ctx.trx);
  return rows[0]?.id ?? null;
}

async function loadConversationInbound(
  ctx: QueryContext,
  conversationId: string,
  opts?: { anchorMessageId?: string },
): Promise<{
  channel: string;
  subject: string | null;
  messages: string[];
  messageIds: string[];
  sourceVersion: string;
} | null> {
  const convRes = await sql<{ provider: string; subject: string | null }>`
    SELECT ch.provider, c.subject
    FROM ludy_kernel.conversation c
    JOIN ludy_kernel.channel_connection ch ON ch.org_id = c.org_id AND ch.id = c.channel_connection_id
    WHERE c.org_id = ${ctx.orgId}::uuid
      AND c.id = ${conversationId}::uuid
      AND c.kind IN ('email', 'direct')
    LIMIT 1`.execute(ctx.trx);
  const conv = convRes.rows[0];
  if (!conv) return null;

  const msgs = await sql<{ id: string; body: string }>`
    SELECT m.id, m.body
    FROM ludy_kernel.conversation_message m
    WHERE m.org_id = ${ctx.orgId}::uuid
      AND m.conversation_id = ${conversationId}::uuid
      AND m.direction = 'in'
      AND m.platform_removed_at IS NULL
      AND m.hidden_at IS NULL
      AND NOT m.from_bot
      AND (
        (m.kind = 'email' AND m.sender_verified IS TRUE)
        OR (m.kind = 'direct' AND m.sender_verified IS NOT FALSE)
      )
      AND m.body <> ''
    ORDER BY m.seq DESC
    LIMIT ${DY_GATE_MESSAGES_MAX}`.execute(ctx.trx);

  const kept = msgs.rows
    .reverse()
    .map((r) => ({ id: r.id, body: r.body, text: plainLine(r.body, DY_GATE_MESSAGE_CHARS) }))
    .filter((r) => r.text !== '');
  if (kept.length === 0) return null;

  const versionRows = new Map(kept.map((r) => [r.id, { id: r.id, body: r.body }]));
  if (opts?.anchorMessageId && !versionRows.has(opts.anchorMessageId)) {
    const anchor = await sql<{ id: string; body: string }>`
      SELECT id, body
      FROM ludy_kernel.conversation_message
      WHERE org_id = ${ctx.orgId}::uuid
        AND conversation_id = ${conversationId}::uuid
        AND id = ${opts.anchorMessageId}::uuid
        AND direction = 'in'
        AND platform_removed_at IS NULL
        AND hidden_at IS NULL
      LIMIT 1`.execute(ctx.trx);
    if (anchor.rows[0]) versionRows.set(anchor.rows[0].id, anchor.rows[0]);
  }

  return {
    channel: conv.provider,
    subject: conv.subject ? plainLine(conv.subject, 200) || null : null,
    messages: kept.map((r) => r.text),
    messageIds: kept.map((r) => r.id),
    sourceVersion: computeInboundSourceVersion([...versionRows.values()]),
  };
}

/**
 * Evaluates a meeting-published or inbound-message event strictly deterministically (0 LLM calls).
 * Returns candidate bundles to stage/dispatch and whether built-in AI generation is admitted.
 */
export const dyBundleEvaluate = defineQuery({
  name: 'crm.dy_bundle.evaluate',
  input: zDyBundleEvalInput,
  access: 'system',
  handler: async (ctx, input): Promise<DyBundleEvalResult> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới đánh giá được sự kiện gợi ý hành động');
    }
    const crmOn = ctx.installed('crm') && (ctx.appEnabled ? await ctx.appEnabled('crm') : true);
    if (!crmOn) {
      return { outcome: 'skip', skipReason: 'module_off', aiAllowed: false, candidates: [], externalWakeCandidate: null };
    }
    const aiAllowed = await isAiGateOpen(ctx, input.sourceKind);

    if (input.sourceKind === 'meeting_published') {
      if (input.dealIds.length === 0) {
        return { outcome: 'skip', skipReason: 'no_open_deal', aiAllowed, candidates: [], externalWakeCandidate: null };
      }
      const { rows: deals } = await sql<DealRow>`
        SELECT d.id,
               d.title,
               s.name AS stage_name,
               d.amount::text AS amount,
               d.currency,
               d.expected_close::text AS expected_close,
               k.id AS canonical_party_id,
               k.name AS contact_name,
               d.source_conversation_id,
               COALESCE(d.owner_user_id, d.created_by) AS rep_user_id
        FROM ludy_crm.deal d
        JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
        JOIN ludy_kernel.party p ON p.org_id = d.org_id AND p.id = d.party_id
        JOIN ludy_kernel.party k ON k.org_id = p.org_id AND k.id = coalesce(p.duplicate_of, p.id) AND k.duplicate_of IS NULL
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND d.id = ANY(${input.dealIds}::uuid[])
          AND d.closed_at IS NULL
          AND s.kind = 'open'
          AND p.erased_at IS NULL
          AND k.erased_at IS NULL
          AND p.name <> ${ERASED_PARTY_NAME}
          AND k.name <> ${ERASED_PARTY_NAME}
        ORDER BY d.updated_at DESC, d.id DESC`.execute(ctx.trx);
      if (deals.length === 0) {
        return { outcome: 'skip', skipReason: 'no_open_deal', aiAllowed, candidates: [], externalWakeCandidate: null };
      }

      const candidates: DyBundleEvalCandidate[] = [];
      for (const deal of deals) {
        const bundleKey = `builtin:meeting_published:${input.meetingId}:${input.sourceOccurredAt}:${deal.id}`;
        if (
          await isDebounced(ctx, {
            bundleKey,
            dealId: deal.id,
            sourceKind: 'meeting_published',
            conversationId: null,
            minutesVersion: input.minutesVersion ?? null,
          })
        ) {
          continue;
        }
        const quote = await latestQuoteForDeal(ctx, deal.id, deal.canonical_party_id);
        const repStyle = await loadRepStyleForUser(ctx.trx, ctx.orgId, deal.rep_user_id);
        const conversationId =
          (await verifiedDealSourceConversation(ctx, deal.canonical_party_id, deal.source_conversation_id)) ??
          (await latestConversationForParty(ctx, deal.canonical_party_id));
        const facts = zDyBundleFacts.parse({
          sourceKind: 'meeting_published',
          deal: {
            title: deal.title,
            stage: deal.stage_name,
            amount: deal.amount,
            currency: deal.currency.trim().toUpperCase(),
            expectedClose: deal.expected_close,
            contactName: deal.contact_name,
          },
          conversationId,
          meeting: {
            title: input.title,
            heldOn: input.heldOn,
            summary: input.summary,
            decisions: input.decisions,
            actionItems: input.actionItems,
          },
          inbound: null,
          quote,
          repStyle,
        });
        candidates.push({
          bundleKey,
          sourceKind: 'meeting_published',
          sourceId: input.meetingId,
          sourceOccurredAt: input.sourceOccurredAt,
          dealId: deal.id,
          partyId: deal.canonical_party_id,
          conversationId,
          contextMessageIds: [],
          sourceVersion: null,
          facts,
        });
      }

      if (candidates.length === 0) {
        return { outcome: 'skip', skipReason: 'debounced', aiAllowed, candidates: [], externalWakeCandidate: null };
      }
      return { outcome: 'ready', skipReason: null, aiAllowed, candidates, externalWakeCandidate: null };
    }

    // Inbound message / email deterministic filter
    if (
      (input.kind !== 'email' && input.kind !== 'direct') ||
      input.isHistorySync ||
      dyInboundAutoFilter({ isAutoReply: input.isAutoReply, fromBot: input.fromBot })
    ) {
      return { outcome: 'skip', skipReason: 'filtered_auto_or_kind', aiAllowed, candidates: [], externalWakeCandidate: null };
    }
    if (!input.senderVerified) {
      return { outcome: 'skip', skipReason: 'unverified_sender', aiAllowed, candidates: [], externalWakeCandidate: null };
    }

    const threadRes = await sql<{
      id: string;
      kind: string;
      status: string;
      intent: string | null;
      sender_unverified: boolean | null;
      sender_external_id: string | null;
      msg_verified: boolean | null;
      msg_direction: string;
      msg_removed: boolean;
      msg_hidden: boolean;
      canonical_party_id: string | null;
      party_erased: boolean;
      msg_seq: number;
      has_outbound_reply: boolean;
      unanswered_since: Date | null;
      has_prior_inbound_in_run: boolean;
    }>`
      SELECT c.id,
             c.kind,
             c.status,
             c.intent,
             c.sender_unverified,
             i.external_user_id AS sender_external_id,
             m.sender_verified AS msg_verified,
             m.direction AS msg_direction,
             (m.platform_removed_at IS NOT NULL) AS msg_removed,
             (m.hidden_at IS NOT NULL) AS msg_hidden,
             k.id AS canonical_party_id,
             (
               p.id IS NULL OR k.id IS NULL
               OR p.erased_at IS NOT NULL OR k.erased_at IS NOT NULL
               OR p.name = ${ERASED_PARTY_NAME} OR k.name = ${ERASED_PARTY_NAME}
             ) AS party_erased,
             m.seq AS msg_seq,
             EXISTS (
               SELECT 1 FROM ludy_kernel.conversation_message o
               WHERE o.org_id = c.org_id
                 AND o.conversation_id = c.id
                 AND o.direction = 'out'
                 AND NOT o.is_auto_reply
             ) AS has_outbound_reply,
             (
               SELECT pg_catalog.min(mi.received_at)
               FROM ludy_kernel.conversation_message mi
               WHERE mi.org_id = c.org_id
                 AND mi.conversation_id = c.id
                 AND mi.direction = 'in'
                 AND mi.platform_removed_at IS NULL
                 AND mi.hidden_at IS NULL
                 AND mi.seq > COALESCE((
                   SELECT pg_catalog.max(o.seq)
                   FROM ludy_kernel.conversation_message o
                   WHERE o.org_id = c.org_id
                     AND o.conversation_id = c.id
                     AND o.direction = 'out'
                     AND NOT o.is_auto_reply
                 ), 0)
             ) AS unanswered_since,
             EXISTS (
               SELECT 1
               FROM ludy_kernel.conversation_message mi
               WHERE mi.org_id = c.org_id
                 AND mi.conversation_id = c.id
                 AND mi.direction = 'in'
                 AND mi.seq < m.seq
                 AND mi.seq > COALESCE((
                   SELECT pg_catalog.max(o.seq)
                   FROM ludy_kernel.conversation_message o
                   WHERE o.org_id = c.org_id
                     AND o.conversation_id = c.id
                     AND o.direction = 'out'
                     AND NOT o.is_auto_reply
                 ), 0)
             ) AS has_prior_inbound_in_run
      FROM ludy_kernel.conversation c
      JOIN ludy_kernel.conversation_message m ON m.org_id = c.org_id AND m.conversation_id = c.id AND m.id = ${input.messageId}::uuid
      LEFT JOIN ludy_kernel.conversation_identity i ON i.org_id = c.org_id AND i.id = c.identity_id
      LEFT JOIN ludy_kernel.party p ON p.org_id = c.org_id AND p.id = c.party_id
      LEFT JOIN ludy_kernel.party k ON k.org_id = p.org_id AND k.id = coalesce(p.duplicate_of, p.id) AND k.duplicate_of IS NULL
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.id = ${input.conversationId}::uuid
      LIMIT 1`.execute(ctx.trx);

    const thread = threadRes.rows[0];
    if (
      !thread ||
      thread.status === 'resolved' ||
      thread.msg_direction !== 'in' ||
      thread.msg_removed ||
      thread.msg_hidden
    ) {
      return { outcome: 'skip', skipReason: 'message_not_eligible', aiAllowed, candidates: [], externalWakeCandidate: null };
    }
    if (thread.intent === 'spam') {
      return { outcome: 'skip', skipReason: 'filtered_spam', aiAllowed, candidates: [], externalWakeCandidate: null };
    }
    if (thread.sender_unverified !== false || thread.party_erased || !thread.canonical_party_id) {
      return { outcome: 'skip', skipReason: 'unverified_contact', aiAllowed, candidates: [], externalWakeCandidate: null };
    }
    if (thread.kind === 'email') {
      if (thread.msg_verified !== true) {
        return { outcome: 'skip', skipReason: 'unverified_sender', aiAllowed, candidates: [], externalWakeCandidate: null };
      }
      if (dyInboundAutoFilter({ senderAddress: thread.sender_external_id })) {
        return { outcome: 'skip', skipReason: 'filtered_noreply_sender', aiAllowed, candidates: [], externalWakeCandidate: null };
      }
    } else if (thread.msg_verified === false) {
      return { outcome: 'skip', skipReason: 'unverified_sender', aiAllowed, candidates: [], externalWakeCandidate: null };
    }

    const dealRes = await sql<DealRow>`
      SELECT d.id,
             d.title,
             s.name AS stage_name,
             d.amount::text AS amount,
             d.currency,
             d.expected_close::text AS expected_close,
             ${thread.canonical_party_id}::uuid AS canonical_party_id,
             k.name AS contact_name,
             d.source_conversation_id,
             COALESCE(d.owner_user_id, d.created_by) AS rep_user_id
      FROM ludy_crm.deal d
      JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
      JOIN ludy_kernel.party dp ON dp.org_id = d.org_id AND dp.id = d.party_id
      JOIN ludy_kernel.party k ON k.org_id = dp.org_id AND k.id = coalesce(dp.duplicate_of, dp.id) AND k.duplicate_of IS NULL
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND k.id = ${thread.canonical_party_id}::uuid
        AND d.closed_at IS NULL
        AND s.kind = 'open'
        AND dp.erased_at IS NULL
        AND k.erased_at IS NULL
        AND k.name <> ${ERASED_PARTY_NAME}
      ORDER BY (d.source_conversation_id = ${thread.id}::uuid) DESC NULLS LAST, d.updated_at DESC, d.id DESC
      LIMIT 1`.execute(ctx.trx);

    const deal = dealRes.rows[0];
    if (!deal) {
      return { outcome: 'skip', skipReason: 'no_open_deal', aiAllowed, candidates: [], externalWakeCandidate: null };
    }

    const bundleKey = `builtin:deal_inbound:${input.messageId}:${deal.id}`;
    if (
      await isDebounced(ctx, {
        bundleKey,
        dealId: deal.id,
        sourceKind: 'deal_inbound',
        conversationId: thread.id,
      })
    ) {
      return { outcome: 'skip', skipReason: 'debounced', aiAllowed, candidates: [], externalWakeCandidate: null };
    }

    const inbound = await loadConversationInbound(ctx, thread.id, { anchorMessageId: input.messageId });
    if (!inbound) {
      return { outcome: 'skip', skipReason: 'empty_inbound', aiAllowed, candidates: [], externalWakeCandidate: null };
    }
    const quote = await latestQuoteForDeal(ctx, deal.id, deal.canonical_party_id);
    const repStyle = await loadRepStyleForUser(ctx.trx, ctx.orgId, deal.rep_user_id);
    const facts = zDyBundleFacts.parse({
      sourceKind: 'deal_inbound',
      deal: {
        title: deal.title,
        stage: deal.stage_name,
        amount: deal.amount,
        currency: deal.currency.trim().toUpperCase(),
        expectedClose: deal.expected_close,
        contactName: deal.contact_name,
      },
      conversationId: thread.id,
      meeting: null,
      inbound: {
        channel: inbound.channel,
        subject: inbound.subject,
        messages: inbound.messages,
      },
      quote,
      repStyle,
    });

    return {
      outcome: 'ready',
      skipReason: null,
      aiAllowed,
      candidates: [
        {
          bundleKey,
          sourceKind: 'deal_inbound',
          sourceId: input.messageId,
          sourceOccurredAt: input.occurredAt,
          dealId: deal.id,
          partyId: deal.canonical_party_id,
          conversationId: thread.id,
          contextMessageIds: inbound.messageIds,
          sourceVersion: inbound.sourceVersion,
          facts,
        },
      ],
      externalWakeCandidate: {
        conversationId: thread.id,
        messageId: input.messageId,
        kind: thread.kind === 'email' ? 'email' : 'direct',
        occurredAt: input.occurredAt,
        unansweredSince: (thread.unanswered_since ?? new Date(input.occurredAt)).toISOString(),
        hasOutboundReply: thread.has_outbound_reply,
        hasPriorInboundInRun: thread.has_prior_inbound_in_run,
      },
    };
  },
});

/** Re-loads verified facts cleanly for QUEUES.crmDyBundleGenerate without storing PII in pg-boss jobs. */
export const dyBundleGenerateSource = defineQuery({
  name: 'crm.dy_bundle.generate_source',
  input: zDyBundleGenerateSourceInput,
  access: 'system',
  handler: async (ctx, input): Promise<DyBundleGenerateSourceResult> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới đọc dữ liệu tạo gợi ý hành động');
    }
    const crmOn = ctx.installed('crm') && (ctx.appEnabled ? await ctx.appEnabled('crm') : true);
    if (!crmOn) {
      return { ready: false, skipReason: 'module_off', aiAllowed: false, partyId: null, contextMessageIds: [], sourceVersion: null, facts: null };
    }

    const { rows: dupRows } = await sql<{ reason: string }>`
      SELECT 'already_staged' AS reason
      FROM ludy_crm.dy_action_bundle
      WHERE org_id = ${ctx.orgId}::uuid AND idempotency_key = ${input.bundleKey}
      UNION ALL
      SELECT 'debounced' AS reason
      FROM ludy_crm.dy_action_bundle b
      WHERE b.org_id = ${ctx.orgId}::uuid
        AND b.origin = 'builtin'
        AND NOT (b.source_kind = 'meeting_published' AND b.status = 'dismissed' AND b.decided_by IS NULL)
        AND b.created_at >= pg_catalog.now() - pg_catalog.make_interval(mins => ${DY_BUNDLE_DEBOUNCE_MINUTES}::int)
        AND (
          (b.deal_id = ${input.dealId}::uuid AND b.source_kind = ${input.sourceKind})
          ${
            input.sourceKind === 'deal_inbound' && input.conversationId
              ? sql`OR (b.source_kind = 'deal_inbound' AND b.conversation_id = ${input.conversationId}::uuid)`
              : sql``
          }
        )
      UNION ALL
      SELECT 'debounced' AS reason
      FROM ludy_kernel.outbox_event self_e
      WHERE self_e.org_id = ${ctx.orgId}::uuid
        AND self_e.type = 'crm.dy_bundle.generate_requested'
        AND self_e.created_at >= pg_catalog.now() - pg_catalog.make_interval(mins => ${DY_BUNDLE_DEBOUNCE_MINUTES}::int)
        AND self_e.payload ->> 'bundleKey' = ${input.bundleKey}
        AND EXISTS (
          SELECT 1 FROM ludy_kernel.outbox_event other_e
          WHERE other_e.org_id = ${ctx.orgId}::uuid
            AND other_e.type = 'crm.dy_bundle.generate_requested'
            AND other_e.created_at >= pg_catalog.now() - pg_catalog.make_interval(mins => ${DY_BUNDLE_DEBOUNCE_MINUTES}::int)
            AND other_e.payload ->> 'bundleKey' <> ${input.bundleKey}
            AND (other_e.created_at, other_e.id) < (self_e.created_at, self_e.id)
            AND (
              (
                other_e.payload ->> 'dealId' = ${input.dealId}
                AND other_e.payload ->> 'sourceKind' = ${input.sourceKind}
                ${
                  input.sourceKind === 'meeting_published' && input.minutesVersion
                    ? sql`AND (other_e.payload ->> 'minutesVersion') IS NOT DISTINCT FROM ${input.minutesVersion}`
                    : sql``
                }
              )
              ${
                input.sourceKind === 'deal_inbound' && input.conversationId
                  ? sql`OR (other_e.payload ->> 'sourceKind' = 'deal_inbound' AND other_e.payload ->> 'conversationId' = ${input.conversationId})`
                  : sql``
              }
            )
        )
      LIMIT 1`.execute(ctx.trx);
    if (dupRows[0]) {
      return { ready: false, skipReason: dupRows[0].reason, aiAllowed: false, partyId: null, contextMessageIds: [], sourceVersion: null, facts: null };
    }

    const dealRes = await sql<DealRow>`
      SELECT d.id,
             d.title,
             s.name AS stage_name,
             d.amount::text AS amount,
             d.currency,
             d.expected_close::text AS expected_close,
             k.id AS canonical_party_id,
             k.name AS contact_name,
             d.source_conversation_id,
             COALESCE(d.owner_user_id, d.created_by) AS rep_user_id
      FROM ludy_crm.deal d
      JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
      JOIN ludy_kernel.party p ON p.org_id = d.org_id AND p.id = d.party_id
      JOIN ludy_kernel.party k ON k.org_id = p.org_id AND k.id = coalesce(p.duplicate_of, p.id) AND k.duplicate_of IS NULL
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND d.id = ${input.dealId}::uuid
        AND d.closed_at IS NULL
        AND s.kind = 'open'
        AND p.erased_at IS NULL
        AND k.erased_at IS NULL
        AND p.name <> ${ERASED_PARTY_NAME}
        AND k.name <> ${ERASED_PARTY_NAME}
      LIMIT 1`.execute(ctx.trx);

    const deal = dealRes.rows[0];
    if (!deal) {
      return { ready: false, skipReason: 'no_open_deal', aiAllowed: false, partyId: null, contextMessageIds: [], sourceVersion: null, facts: null };
    }

    const expectedParty = await sql<{ canonical_id: string; erased: boolean }>`
      SELECT coalesce(p.duplicate_of, p.id) AS canonical_id,
             (p.erased_at IS NOT NULL OR p.name = ${ERASED_PARTY_NAME}) AS erased
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ${input.partyId}::uuid
      LIMIT 1`.execute(ctx.trx);
    const exp = expectedParty.rows[0];
    if (!exp || exp.erased || exp.canonical_id !== deal.canonical_party_id) {
      return { ready: false, skipReason: 'party_changed', aiAllowed: false, partyId: null, contextMessageIds: [], sourceVersion: null, facts: null };
    }

    const aiAllowed = await isAiGateOpen(ctx, input.sourceKind);
    const quote = await latestQuoteForDeal(ctx, deal.id, deal.canonical_party_id);
    const repStyle = await loadRepStyleForUser(ctx.trx, ctx.orgId, deal.rep_user_id);

    if (input.sourceKind === 'meeting_published') {
      if (!input.meeting) {
        return { ready: false, skipReason: 'meeting_unavailable', aiAllowed, partyId: null, contextMessageIds: [], sourceVersion: null, facts: null };
      }
      const conversationId =
        (await verifiedDealSourceConversation(ctx, deal.canonical_party_id, input.conversationId)) ??
        (await verifiedDealSourceConversation(ctx, deal.canonical_party_id, deal.source_conversation_id)) ??
        (await latestConversationForParty(ctx, deal.canonical_party_id));
      return {
        ready: true,
        skipReason: null,
        aiAllowed,
        partyId: deal.canonical_party_id,
        contextMessageIds: [],
        sourceVersion: null,
        facts: zDyBundleFacts.parse({
          sourceKind: 'meeting_published',
          deal: {
            title: deal.title,
            stage: deal.stage_name,
            amount: deal.amount,
            currency: deal.currency.trim().toUpperCase(),
            expectedClose: deal.expected_close,
            contactName: deal.contact_name,
          },
          conversationId,
          meeting: input.meeting,
          inbound: null,
          quote,
          repStyle,
        }),
      };
    }

    if (!input.conversationId) {
      return { ready: false, skipReason: 'missing_conversation', aiAllowed, partyId: null, contextMessageIds: [], sourceVersion: null, facts: null };
    }

    const threadVerify = await sql<{
      kind: string;
      status: string;
      intent: string | null;
      sender_unverified: boolean | null;
      sender_external_id: string | null;
      msg_verified: boolean | null;
      msg_direction: string;
      msg_removed: boolean;
      msg_hidden: boolean;
      canonical_party_id: string | null;
      party_erased: boolean;
    }>`
      SELECT c.kind,
             c.status,
             c.intent,
             c.sender_unverified,
             i.external_user_id AS sender_external_id,
             m.sender_verified AS msg_verified,
             m.direction AS msg_direction,
             (m.platform_removed_at IS NOT NULL) AS msg_removed,
             (m.hidden_at IS NOT NULL) AS msg_hidden,
             k.id AS canonical_party_id,
             (
               p.id IS NULL OR k.id IS NULL
               OR p.erased_at IS NOT NULL OR k.erased_at IS NOT NULL
               OR p.name = ${ERASED_PARTY_NAME} OR k.name = ${ERASED_PARTY_NAME}
             ) AS party_erased
      FROM ludy_kernel.conversation c
      JOIN ludy_kernel.conversation_message m
        ON m.org_id = c.org_id
       AND m.conversation_id = c.id
       AND m.id = ${input.sourceId}::uuid
      LEFT JOIN ludy_kernel.conversation_identity i ON i.org_id = c.org_id AND i.id = c.identity_id
      LEFT JOIN ludy_kernel.party p ON p.org_id = c.org_id AND p.id = c.party_id
      LEFT JOIN ludy_kernel.party k ON k.org_id = p.org_id AND k.id = coalesce(p.duplicate_of, p.id) AND k.duplicate_of IS NULL
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.id = ${input.conversationId}::uuid
      LIMIT 1`.execute(ctx.trx);
    const verified = threadVerify.rows[0];
    if (
      !verified ||
      (verified.kind !== 'email' && verified.kind !== 'direct') ||
      verified.status === 'resolved' ||
      verified.intent === 'spam' ||
      verified.sender_unverified !== false ||
      verified.msg_direction !== 'in' ||
      verified.msg_removed ||
      verified.msg_hidden ||
      verified.party_erased ||
      verified.canonical_party_id !== deal.canonical_party_id ||
      (verified.kind === 'email'
        ? verified.msg_verified !== true || dyInboundAutoFilter({ senderAddress: verified.sender_external_id })
        : verified.msg_verified === false)
    ) {
      return { ready: false, skipReason: 'message_or_contact_changed', aiAllowed: false, partyId: null, contextMessageIds: [], sourceVersion: null, facts: null };
    }

    const inbound = await loadConversationInbound(ctx, input.conversationId, { anchorMessageId: input.sourceId });
    if (!inbound) {
      return { ready: false, skipReason: 'empty_inbound', aiAllowed, partyId: null, contextMessageIds: [], sourceVersion: null, facts: null };
    }
    return {
      ready: true,
      skipReason: null,
      aiAllowed,
      partyId: deal.canonical_party_id,
      contextMessageIds: inbound.messageIds,
      sourceVersion: inbound.sourceVersion,
      facts: zDyBundleFacts.parse({
        sourceKind: 'deal_inbound',
        deal: {
          title: deal.title,
          stage: deal.stage_name,
          amount: deal.amount,
          currency: deal.currency.trim().toUpperCase(),
          expectedClose: deal.expected_close,
          contactName: deal.contact_name,
        },
        conversationId: input.conversationId,
        meeting: null,
        inbound: {
          channel: inbound.channel,
          subject: inbound.subject,
          messages: inbound.messages,
        },
        quote,
        repStyle,
      }),
    };
  },
});

export const dyBundleGateQueries = [dyBundleEvaluate, dyBundleGenerateSource];
