// SPDX-License-Identifier: AGPL-3.0-only
// Campaign reply evaluation and human-approved suppression proposals (#9834).
// Deterministic keyword detection runs first with zero egress; optional AI classification runs only via
// email.reply.queue_ai_classify -> email-campaign-reply-ai under the AI budget meter. Both paths create a
// tainted suppression proposal (`email.reply.suppress_approved`) that an owner or admin must approve.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  EMAIL_REPLY_SUPPRESS_KIND,
  isMailAddress,
  zApprovedCall,
  zId,
} from '@ludy/kernel-contract';
import { isSuppressed, mailAddressHash, requireApprover } from '@ludy/kernel';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { appendConsentAndSyncSubscription } from './consent.ts';

const MATCHED_RULE_RE = /^[a-z0-9_.-]{1,60}$/;

export const zEmailReplyEvalInput = z.strictObject({
  conversationId: zId,
  messageId: zId,
  campaignId: zId,
});

export const zEmailReplySuppressPayload = z.strictObject({
  conversationId: zId,
  messageId: zId,
  campaignId: zId,
  detector: z.enum(['keyword', 'ai']),
  matchedRule: z.string().min(1).max(60).regex(MATCHED_RULE_RE),
});

export type EmailReplySuppressPayload = z.infer<typeof zEmailReplySuppressPayload>;

export interface EmailReplyEvalSource {
  conversationId: string;
  messageId: string;
  campaignId: string;
  campaignName: string | null;
  subject: string | null;
  body: string;
  alreadySuppressed: boolean;
  hasActiveProposal: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

interface VerifiedReplyContext {
  conversationId: string;
  messageId: string;
  campaignId: string;
  campaignMailMessageId: string | null;
  campaignName: string | null;
  subject: string | null;
  body: string;
  senderEmail: string;
  senderHash: string;
  alreadySuppressed: boolean;
  hasActiveProposal: boolean;
}

const requireSystem = (ctx: Pick<CommandContext, 'actor'>): void => {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
  }
};

async function loadVerifiedCampaignReply(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  input: { conversationId: string; messageId: string; campaignId: string },
  now: Date,
): Promise<VerifiedReplyContext | null> {
  const { rows } = await sql<{
    conversation_id: string;
    campaign_id: string | null;
    campaign_mail_message_id: string | null;
    subject: string | null;
    message_id: string;
    body: string;
    sender_email: string | null;
    identity_erased_at: Date | null;
    party_erased_at: Date | null;
    campaign_name: string | null;
  }>`
    SELECT
      c.id AS conversation_id,
      c.campaign_id,
      c.campaign_mail_message_id,
      c.subject,
      m.id AS message_id,
      m.body,
      i.external_user_id AS sender_email,
      i.erased_at AS identity_erased_at,
      p.erased_at AS party_erased_at,
      camp.name AS campaign_name
    FROM ludy_kernel.conversation c
    JOIN ludy_kernel.conversation_message m
      ON m.org_id = c.org_id
     AND m.conversation_id = c.id
     AND m.id = ${input.messageId}::uuid
    LEFT JOIN ludy_kernel.conversation_identity i
      ON i.org_id = c.org_id
     AND i.id = c.identity_id
    LEFT JOIN ludy_kernel.party p0
      ON p0.org_id = c.org_id
     AND p0.id = c.party_id
    LEFT JOIN ludy_kernel.party p
      ON p.org_id = p0.org_id
     AND p.id = COALESCE(p0.duplicate_of, p0.id)
    LEFT JOIN ludy_email.campaign camp
      ON camp.org_id = c.org_id
     AND camp.id = c.campaign_id
    WHERE c.org_id = ${ctx.orgId}::uuid
      AND c.id = ${input.conversationId}::uuid
      AND c.kind = 'email'
      AND c.campaign_id = ${input.campaignId}::uuid
      AND m.direction = 'in'
      AND m.sender_verified = true
      AND NOT m.is_auto_reply
      AND m.platform_removed_at IS NULL
    LIMIT 1`.execute(ctx.trx);

  const row = rows[0];
  if (!row || !row.campaign_id) return null;
  if (row.identity_erased_at !== null || row.party_erased_at !== null) return null;
  const senderEmail = row.sender_email?.trim().toLowerCase() ?? '';
  if (!senderEmail || !isMailAddress(senderEmail)) return null;

  const senderHash = await mailAddressHash(ctx, senderEmail);
  const alreadySuppressed = await isSuppressed(ctx, senderHash, 'marketing', now);
  const propRes = await sql<{ found: number }>`
    SELECT 1 AS found
    FROM ludy_kernel.proposal
    WHERE org_id = ${ctx.orgId}::uuid
      AND command = 'email.reply.suppress_approved'
      AND status IN ('pending', 'approved', 'executed')
      AND payload ->> 'conversationId' = ${input.conversationId}
    LIMIT 1`.execute(ctx.trx);

  return {
    conversationId: row.conversation_id,
    messageId: row.message_id,
    campaignId: row.campaign_id,
    campaignMailMessageId: row.campaign_mail_message_id,
    campaignName: row.campaign_name,
    subject: row.subject,
    body: row.body,
    senderEmail,
    senderHash,
    alreadySuppressed,
    hasActiveProposal: propRes.rows.length > 0,
  };
}

async function readEmailAiGate(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
): Promise<{ aiStopped: boolean; aiBudgetSpent: boolean }> {
  const { rows } = await sql<{ ai_stopped: boolean; budget_spent: boolean }>`
    SELECT
      (
        ludy_kernel.global_kill_switch_on('ai')
        OR EXISTS (
          SELECT 1 FROM ludy_kernel.kill_switch k
           WHERE k.org_id = ${ctx.orgId}::uuid
             AND k.released_at IS NULL
             AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'email'))
        )
      ) AS ai_stopped,
      ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'email', NULL::uuid) AS budget_spent`.execute(ctx.trx);
  return {
    aiStopped: rows[0]?.ai_stopped === true,
    aiBudgetSpent: rows[0]?.budget_spent === true,
  };
}

// System-only read for the campaign reply worker: loads the reply text and guard flags without returning raw customer email.
export const emailReplyEvalSource = defineQuery({
  name: 'email.reply.eval_source',
  input: zEmailReplyEvalInput,
  access: 'system',
  handler: async (ctx, input): Promise<EmailReplyEvalSource | null> => {
    requireSystem(ctx);
    const loaded = await loadVerifiedCampaignReply(ctx, input, new Date());
    if (!loaded) return null;
    const aiGate = await readEmailAiGate(ctx);
    return {
      conversationId: loaded.conversationId,
      messageId: loaded.messageId,
      campaignId: loaded.campaignId,
      campaignName: loaded.campaignName,
      subject: loaded.subject,
      body: loaded.body,
      alreadySuppressed: loaded.alreadySuppressed,
      hasActiveProposal: loaded.hasActiveProposal,
      aiStopped: aiGate.aiStopped,
      aiBudgetSpent: aiGate.aiBudgetSpent,
    };
  },
});

// R2 boundary that hands an unmatched verified campaign reply to the AI classification queue when AI is active.
export const emailReplyQueueAiClassify = defineCommand({
  name: 'email.reply.queue_ai_classify',
  input: zEmailReplyEvalInput,
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  target: (input) => ({ type: 'kernel.conversation', id: input.conversationId }),
  handler: async (ctx, input): Promise<{ queued: boolean }> => {
    requireSystem(ctx);
    const loaded = await loadVerifiedCampaignReply(ctx, input, ctx.now);
    if (!loaded || loaded.alreadySuppressed || loaded.hasActiveProposal) {
      ctx.audit({ conversation_id: input.conversationId, message_id: input.messageId, campaign_id: input.campaignId, queued: false });
      return { queued: false };
    }
    const aiGate = await readEmailAiGate(ctx);
    if (aiGate.aiStopped || aiGate.aiBudgetSpent) {
      ctx.audit({ conversation_id: input.conversationId, message_id: input.messageId, campaign_id: input.campaignId, queued: false });
      return { queued: false };
    }
    await ctx.emit('email.reply.ai_classify_requested', {
      conversationId: loaded.conversationId,
      messageId: loaded.messageId,
      campaignId: loaded.campaignId,
    });
    ctx.audit({ conversation_id: loaded.conversationId, message_id: loaded.messageId, campaign_id: loaded.campaignId, queued: true });
    return { queued: true };
  },
});

// System preparer invoked by kernel.proposal.request_system for email.reply.suppress_approved.
// Keeps zero PII in proposal title and payload (IDs + detector code only).
export const emailReplyPrepareSuppression = defineCommand({
  name: 'email.reply.prepare_suppression',
  input: zEmailReplySuppressPayload,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.conversation', id: input.conversationId }),
  handler: async (ctx, input) => {
    requireSystem(ctx);
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy.email.reply_suppress:${ctx.orgId}:${input.conversationId}`}, 0))`.execute(ctx.trx);
    const loaded = await loadVerifiedCampaignReply(ctx, input, ctx.now);
    if (!loaded) {
      throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy phản hồi chiến dịch hợp lệ để tạo đề xuất chặn gửi');
    }
    if (loaded.alreadySuppressed) {
      throw new DomainError('ALREADY_SUPPRESSED', 409, 'Địa chỉ email này đã nằm trong danh sách chặn tiếp thị');
    }
    if (loaded.hasActiveProposal) {
      throw new DomainError('PROPOSAL_ALREADY_EXISTS', 409, 'Hội thoại này đã có đề xuất chặn gửi email tiếp thị');
    }
    ctx.audit({
      conversation_id: loaded.conversationId,
      message_id: loaded.messageId,
      campaign_id: loaded.campaignId,
      detector: input.detector,
      matched_rule: input.matchedRule,
    });
    return {
      kind: EMAIL_REPLY_SUPPRESS_KIND,
      command: 'email.reply.suppress_approved',
      title: 'Chặn gửi email tiếp thị theo phản hồi chiến dịch',
      payload: {
        conversationId: loaded.conversationId,
        messageId: loaded.messageId,
        campaignId: loaded.campaignId,
        detector: input.detector,
        matchedRule: input.matchedRule,
      },
      tainted: true,
    };
  },
});

// Human-approved execution of an Uy campaign-reply suppression proposal:
// adds a marketing suppression via kernel.mail.suppression.add and opts out matching active subscriptions.
export const emailReplySuppressApproved = defineCommand({
  name: 'email.reply.suppress_approved',
  input: zApprovedCall(zEmailReplySuppressPayload),
  risk: 'R2',
  sideEffect: 'internal',
  access: 'proposal',
  proposalKind: EMAIL_REPLY_SUPPRESS_KIND,
  target: (input) => ({ type: 'kernel.conversation', id: input.payload.conversationId }),
  handler: async (ctx, input): Promise<{ suppressed: boolean; unsubscribedCount: number }> => {
    requireApprover(ctx);
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới duyệt chặn gửi email được');
    }
    const { payload } = input;
    const loaded = await loadVerifiedCampaignReply(ctx, payload, ctx.now);
    if (!loaded) {
      throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy phản hồi chiến dịch hoặc liên hệ đã bị xóa');
    }

    const sup = await ctx.run<{ added: boolean }>('kernel.mail.suppression.add', {
      email: loaded.senderEmail,
      scope: 'marketing',
    });

    // Opt out matching non-erased email subscriptions so future campaign snapshots also exclude this recipient.
    const { rows: activeSubs } = await sql<{ contact_point_id: string; topic_id: string }>`
      SELECT sub.contact_point_id, sub.topic_id
      FROM ludy_kernel.contact_point cp
      JOIN ludy_kernel.party p
        ON p.org_id = cp.org_id
       AND p.id = cp.party_id
       AND p.erased_at IS NULL
      JOIN ludy_email.subscription sub
        ON sub.org_id = cp.org_id
       AND sub.contact_point_id = cp.id
       AND sub.status <> 'unsubscribed'
      WHERE cp.org_id = ${ctx.orgId}::uuid
        AND cp.kind = 'email'
        AND cp.value_norm = ${loaded.senderEmail}
        AND cp.erased_at IS NULL
      ORDER BY sub.contact_point_id, sub.topic_id`.execute(ctx.trx);

    let unsubscribedCount = 0;
    for (const sub of activeSubs) {
      await appendConsentAndSyncSubscription(ctx, {
        contactPointId: sub.contact_point_id,
        topicId: sub.topic_id,
        action: 'opt_out',
        basis: 'api',
        source: 'unsubscribe:mailto',
        evidence: {
          channel: 'unsubscribe',
          messageId: loaded.messageId,
          ...(loaded.campaignMailMessageId ? { mailId: loaded.campaignMailMessageId } : {}),
          recordedBy: ctx.actor.userId,
        },
      });
      unsubscribedCount++;
    }

    ctx.audit({
      conversation_id: loaded.conversationId,
      message_id: loaded.messageId,
      campaign_id: loaded.campaignId,
      detector: payload.detector,
      suppressed: sup.added,
      unsubscribed_count: unsubscribedCount,
    });
    return { suppressed: true, unsubscribedCount };
  },
});

export const campaignReplyCommands = [
  emailReplyQueueAiClassify,
  emailReplyPrepareSuppression,
  emailReplySuppressApproved,
];

export const campaignReplyQueries = [emailReplyEvalSource];
