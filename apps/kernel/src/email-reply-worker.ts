// SPDX-License-Identifier: AGPL-3.0-only
// Two-stage campaign reply opt-out worker (#9834):
// 1. runEmailCampaignReplyEval (egress: 'none'): runs deterministic keyword rules after stripping quoted email
//    history; creates a human-approved suppression proposal directly on match, or queues AI classification via
//    email.reply.queue_ai_classify (R2 external) when AI is active.
// 2. runEmailCampaignReplyAi (egress: ['provider:ai']): calls EmailReplyOptOutWriter under withAiScope + meter
//    and creates the same human-approved suppression proposal on high-confidence opt-out.
import { AiBudgetExhaustedError, withAiScope, type AiMeter, type EmailReplyOptOutWriter } from '@ludy/agent';
import {
  zConversationCampaignReplyRecordedEvent,
  zEmailReplyAiClassifyRequestedEvent,
} from '@ludy/kernel-contract';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import {
  detectDeterministicOptOut,
  stripQuotedEmailReply,
  type EmailReplyEvalSource,
} from '@ludy/mod-email';

const EVAL_ACTOR = { type: 'system' as const, component: 'email.reply_eval' };
const AI_ACTOR = { type: 'system' as const, component: 'email.reply_ai' };

export interface EmailCampaignReplyEvalJob {
  orgId: string;
  conversationId: string;
  messageId: string;
  campaignId: string;
  campaignMailMessageId: string;
}

export interface EmailCampaignReplyAiJob {
  orgId: string;
  conversationId: string;
  messageId: string;
  campaignId: string;
}

export interface EmailCampaignReplyEvalDeps {
  runtime: Runtime;
  hasAiWriter: boolean;
}

export interface EmailCampaignReplyAiDeps {
  runtime: Runtime;
  emailReplyOptOutWriter: Pick<EmailReplyOptOutWriter, 'classify'> | null;
  meter: AiMeter | null;
}

const IDEMPOTENT_PROPOSAL_CODES = new Set([
  'ALREADY_SUPPRESSED',
  'PROPOSAL_ALREADY_EXISTS',
  'CONVERSATION_NOT_FOUND',
]);

function safeErrorCode(error: unknown): string {
  if (error instanceof DomainError) return error.code;
  if (error instanceof AiBudgetExhaustedError) return 'AI_BUDGET_EXHAUSTED';
  if (error instanceof Error && error.name) return error.name;
  return 'UNKNOWN';
}

export async function runEmailCampaignReplyEval(
  deps: EmailCampaignReplyEvalDeps,
  job: EmailCampaignReplyEvalJob,
): Promise<{ outcome: string; proposed: boolean }> {
  const parsed = zConversationCampaignReplyRecordedEvent.parse({
    conversationId: job.conversationId,
    messageId: job.messageId,
    campaignId: job.campaignId,
    campaignMailMessageId: job.campaignMailMessageId,
  });
  const ctx = { actor: EVAL_ACTOR, orgId: job.orgId };

  if (!(await deps.runtime.appOn(job.orgId, 'email', { fresh: true }))) {
    return { outcome: 'skip_email_off', proposed: false };
  }

  const source = await deps.runtime.query<EmailReplyEvalSource | null>(
    'email.reply.eval_source',
    {
      conversationId: parsed.conversationId,
      messageId: parsed.messageId,
      campaignId: parsed.campaignId,
    },
    ctx,
  );
  if (!source) return { outcome: 'skip_not_found', proposed: false };
  if (source.alreadySuppressed) return { outcome: 'skip_already_suppressed', proposed: false };
  if (source.hasActiveProposal) return { outcome: 'skip_already_proposed', proposed: false };

  const deterministic = detectDeterministicOptOut(source.subject, source.body);
  if (deterministic.matched && deterministic.rule) {
    try {
      await deps.runtime.execute(
        'kernel.proposal.request_system',
        {
          command: 'email.reply.suppress_approved',
          input: {
            conversationId: source.conversationId,
            messageId: source.messageId,
            campaignId: source.campaignId,
            detector: 'keyword',
            matchedRule: deterministic.rule,
          },
        },
        ctx,
      );
      return { outcome: 'proposed_keyword', proposed: true };
    } catch (error) {
      if (error instanceof DomainError && IDEMPOTENT_PROPOSAL_CODES.has(error.code)) {
        return { outcome: `skip_${error.code.toLowerCase()}`, proposed: false };
      }
      throw error;
    }
  }

  if (
    deps.hasAiWriter &&
    !source.aiStopped &&
    !source.aiBudgetSpent &&
    deterministic.strippedBody.length > 0
  ) {
    const queued = await deps.runtime.execute<{ queued: boolean }>(
      'email.reply.queue_ai_classify',
      {
        conversationId: source.conversationId,
        messageId: source.messageId,
        campaignId: source.campaignId,
      },
      ctx,
    );
    return { outcome: queued.queued ? 'queued_ai' : 'skip_ai_gate', proposed: false };
  }

  return { outcome: 'no_opt_out', proposed: false };
}

export async function runEmailCampaignReplyAi(
  deps: EmailCampaignReplyAiDeps,
  job: EmailCampaignReplyAiJob,
): Promise<{ outcome: string; proposed: boolean }> {
  const parsed = zEmailReplyAiClassifyRequestedEvent.parse({
    conversationId: job.conversationId,
    messageId: job.messageId,
    campaignId: job.campaignId,
  });
  const ctx = { actor: AI_ACTOR, orgId: job.orgId };

  if (!(await deps.runtime.appOn(job.orgId, 'email', { fresh: true }))) {
    return { outcome: 'skip_email_off', proposed: false };
  }
  if (!deps.emailReplyOptOutWriter || !deps.meter) {
    return { outcome: 'skip_ai_unavailable', proposed: false };
  }

  const source = await deps.runtime.query<EmailReplyEvalSource | null>(
    'email.reply.eval_source',
    {
      conversationId: parsed.conversationId,
      messageId: parsed.messageId,
      campaignId: parsed.campaignId,
    },
    ctx,
  );
  if (!source) return { outcome: 'skip_not_found', proposed: false };
  if (source.alreadySuppressed) return { outcome: 'skip_already_suppressed', proposed: false };
  if (source.hasActiveProposal) return { outcome: 'skip_already_proposed', proposed: false };
  if (source.aiStopped || source.aiBudgetSpent) return { outcome: 'skip_ai_gate', proposed: false };

  const strippedBody = stripQuotedEmailReply(source.body);
  if (!strippedBody) return { outcome: 'skip_empty', proposed: false };

  let result: Awaited<ReturnType<EmailReplyOptOutWriter['classify']>>;
  try {
    result = await withAiScope({ orgId: job.orgId, meter: deps.meter }, () =>
      deps.emailReplyOptOutWriter!.classify({
        campaignName: source.campaignName,
        subject: source.subject,
        strippedBody,
      }),
    );
  } catch (error) {
    console.warn(`[email-campaign-reply-ai] org ${job.orgId.slice(0, 8)} skipped`, safeErrorCode(error));
    return { outcome: 'ai_error', proposed: false };
  }

  if (result.kind !== 'classified' || !result.isOptOut || result.confidence !== 'high') {
    return { outcome: 'not_opt_out', proposed: false };
  }

  try {
    await deps.runtime.execute(
      'kernel.proposal.request_system',
      {
        command: 'email.reply.suppress_approved',
        input: {
          conversationId: source.conversationId,
          messageId: source.messageId,
          campaignId: source.campaignId,
          detector: 'ai',
          matchedRule: 'ai_opt_out',
        },
      },
      ctx,
    );
    return { outcome: 'proposed_ai', proposed: true };
  } catch (error) {
    if (error instanceof DomainError && IDEMPOTENT_PROPOSAL_CODES.has(error.code)) {
      return { outcome: `skip_${error.code.toLowerCase()}`, proposed: false };
    }
    throw error;
  }
}
