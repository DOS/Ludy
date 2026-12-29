// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Dy AI CSKH & Sales Slice 1 (#13371, docs/plan/dy-cskh-sales-automation.md):
// 1. Help Center RAG Cited Reply Draft (`draftHelpCenterReplyForConversation`):
//    - Queries strictly org-scoped published Help Center articles under caller RLS (`crm.dy_cskh.help_rag_source`).
//    - Runs metered `crm.help_center_reply_draft` outside any DB transaction, verifying every cited articleId
//      against the org-scoped retrieved set.
//    - Falls back cleanly with `matchedArticles` quick-insert links when AI is off, kill-switched, budget-exhausted,
//      or refused. Never writes to DB and never sends any outbound message.
// 2. Automatic Safe Internal Lead Triage (`triageConversationForInbox`):
//    - Computes deterministic baseline + optional metered `crm.lead_triage` outside any DB transaction.
//    - Persists strictly internal non-PII triage metadata via `Runtime.execute('crm.dy_cskh.triage_save', ...)`
//      (Owner Decision A2: safe internal write; zero outbound customer sends).
import {
  AiBudgetExhaustedError,
  buildDeterministicDealFollowupDraft,
  computeDeterministicLeadTriage,
  type InboxReader,
} from '@ludy/agent';
import {
  DY_HELP_RAG_CITATIONS_MAX,
  DY_HELP_RAG_MATCHES_MAX,
  DY_HOT_LEAD_INTENTS,
  type DyConversationTriage,
  type DyConversationTriageInput,
  type DyConversationTriageResult,
  type DyDealFollowupAiState,
  type DyDealFollowupDraftInput,
  type DyDealFollowupDraftResult,
  type DyHelpCitation,
  type DyHelpReplyAiState,
  type DyHelpReplyDraftInput,
  type DyHelpReplyDraftResult,
  type DyHotLead,
  type DyHotLeadIntent,
  type DyHotLeadsInput,
  type DyHotLeadsResult,
  type DyStaleDealsListInput,
  type DyStaleDealsListResult,
  type DyStaleDealsTriageInput,
  type DyStaleDealsTriageResult,
  type DyTriageAiState,
} from '@ludy/kernel-contract';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import type {
  DyDealFollowupSource,
  DyHelpRagCandidateArticle,
  DyHelpRagSource,
  DyHotLeadsSourceItem,
  DyTriageSource,
} from '@ludy/mod-crm';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface DyCskhAi {
  reader: Partial<Pick<InboxReader, 'draftHelpCenterReply' | 'classifyLeadTriage' | 'draftDealFollowup'>> | null;
  draftBudget: DraftBudget;
  triageBudget: DraftBudget;
  dealFollowupBudget?: DraftBudget;
}

export function dyCskhAi(
  reader: DyCskhAi['reader'],
  draftBudget: DraftBudget,
  triageBudget: DraftBudget,
  dealFollowupBudget?: DraftBudget,
): DyCskhAi {
  return {
    reader,
    draftBudget,
    triageBudget,
    dealFollowupBudget: dealFollowupBudget ?? draftBudget,
  };
}

function toCitation(article: DyHelpRagCandidateArticle): DyHelpCitation {
  return {
    articleId: article.articleId,
    slug: article.slug,
    title: article.title,
    summary: article.summary,
    publicPath: article.publicPath,
  };
}

export async function draftHelpCenterReplyForConversation(
  runtime: Runtime,
  ai: DyCskhAi,
  orgId: string,
  actor: UserActor,
  input: DyHelpReplyDraftInput,
): Promise<DyHelpReplyDraftResult> {
  const source = await runtime.query<DyHelpRagSource>('crm.dy_cskh.help_rag_source', input, {
    actor,
    orgId,
  });

  const matchedArticles = source.matchedArticles
    .slice(0, DY_HELP_RAG_MATCHES_MAX)
    .map(toCitation);

  const fallback = (state: DyHelpReplyAiState): DyHelpReplyDraftResult => ({
    ai: state,
    tainted: false,
    portalEnabled: source.portalEnabled,
    orgSlug: source.orgSlug,
    draft: null,
    citations: [],
    matchedArticles,
  });

  const hasCustomerText =
    source.hasPendingCustomerMessage &&
    source.messages.some((m) => m.direction === 'in' && m.body.trim().length > 0);
  if (!hasCustomerText) return fallback('no_text');
  if (source.matchedArticles.length === 0) return fallback('no_articles');

  const ask = ai.reader?.draftHelpCenterReply;
  if (!ask || source.aiStopped) return fallback('off');
  if (!source.wordsAllowed) return fallback('words_off');

  const ticket = ai.draftBudget.take(orgId, actor.userId);
  if (!ticket.allowed) return fallback('busy');

  try {
    const result = await ask({
      language: source.language,
      orgName: source.orgName,
      messages: source.messages,
      articles: source.matchedArticles,
    });
    if (result.kind !== 'ok') {
      if (result.code === 'NO_ARTICLES') return fallback('no_articles');
      if (result.code === 'EMPTY') return fallback('no_text');
      return fallback('refused');
    }

    // Re-verify citation IDs against the org-scoped retrieved map before returning to caller.
    const byId = new Map(source.matchedArticles.map((a) => [a.articleId, a]));
    const citations: DyHelpCitation[] = [];
    for (const id of result.citedArticleIds) {
      const matched = byId.get(id);
      if (!matched) return fallback('refused');
      citations.push(toCitation(matched));
      if (citations.length >= DY_HELP_RAG_CITATIONS_MAX) break;
    }
    if (citations.length === 0) return fallback('refused');

    return {
      ai: 'used',
      tainted: true,
      portalEnabled: source.portalEnabled,
      orgSlug: source.orgSlug,
      draft: result.draft,
      citations,
      matchedArticles,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return fallback('budget');
    console.error(
      '[dy-cskh-ai] Help Center reply draft failed',
      error instanceof Error ? error.name : typeof error,
    );
    return fallback('failed');
  } finally {
    ticket.release();
  }
}

export async function triageConversationForInbox(
  runtime: Runtime,
  ai: DyCskhAi,
  orgId: string,
  actor: UserActor,
  input: DyConversationTriageInput,
): Promise<DyConversationTriageResult> {
  const source = await runtime.query<DyTriageSource>('crm.dy_cskh.triage_source', input, {
    actor,
    orgId,
  });

  // Idempotent per (conversationId, lastSeq) unless caller explicitly forces refresh.
  if (
    !input.force &&
    source.existingTriage !== null &&
    source.existingTriage.lastSeq === source.lastSeq
  ) {
    return {
      ai: 'cached',
      persisted: false,
      triage: source.existingTriage,
    };
  }

  const triageInput = {
    language: source.language,
    channelProvider: source.channelProvider,
    conversationKind: source.conversationKind,
    hasLinkedParty: source.hasLinkedParty,
    hasMatchedHelpArticle: source.hasMatchedHelpArticle,
    inboundMessages: source.inboundMessages,
  };

  const baseline = computeDeterministicLeadTriage(triageInput);
  let aiState: DyTriageAiState = 'off';
  let finalComputed = baseline;
  let triageSource: 'ai' | 'deterministic' = 'deterministic';

  const ask = ai.reader?.classifyLeadTriage;
  if (source.inboundMessages.length === 0) {
    aiState = 'off';
  } else if (!ask || source.aiStopped) {
    aiState = 'off';
  } else if (!source.wordsAllowed) {
    aiState = 'words_off';
  } else {
    const ticket = ai.triageBudget.take(orgId, actor.userId);
    if (!ticket.allowed) {
      aiState = 'busy';
    } else {
      try {
        const result = await ask(triageInput);
        if (result.kind === 'ok') {
          finalComputed = result.triage;
          triageSource = 'ai';
          aiState = 'used';
        } else {
          aiState = 'refused';
        }
      } catch (error: unknown) {
        if (error instanceof AiBudgetExhaustedError) {
          aiState = 'budget';
        } else {
          console.error(
            '[dy-cskh-ai] Lead triage failed',
            error instanceof Error ? error.name : typeof error,
          );
          aiState = 'failed';
        }
      } finally {
        ticket.release();
      }
    }
  }

  const triage: DyConversationTriage = {
    intent: finalComputed.intent,
    score: finalComputed.score,
    tier: finalComputed.tier,
    rationale: finalComputed.rationale,
    tags: [...finalComputed.tags],
    source: triageSource,
    lastSeq: source.lastSeq,
    triagedAt: new Date().toISOString(),
  };

  // Owner Decision A2: strictly internal safe write through Runtime.execute(); ZERO outbound sends.
  let saved: DyConversationTriage;
  try {
    saved = await runtime.execute<DyConversationTriage>(
      'crm.dy_cskh.triage_save',
      {
        conversationId: source.conversationId,
        triage,
        ...(source.inboundHash ? { expectedInboundHash: source.inboundHash } : {}),
      },
      { actor, orgId },
    );
  } catch (error: unknown) {
    if (error instanceof DomainError && error.code === 'CONVERSATION_TRIAGE_STALE') {
      return {
        ai: aiState,
        persisted: false,
        triage: source.existingTriage ?? triage,
      };
    }
    throw error;
  }

  return {
    ai: aiState,
    persisted: saved.triagedAt === triage.triagedAt && saved.lastSeq === triage.lastSeq,
    triage: saved,
  };
}

const isHotLeadIntent = (intent: string): intent is DyHotLeadIntent =>
  (DY_HOT_LEAD_INTENTS as readonly string[]).includes(intent);

/**
 * The hot buying leads among the conversations of an Inbox list (#13721), so a person sees who to answer first without
 * opening each thread. Dy's saved triage counts while no newer customer message arrived; otherwise the signal rules score
 * the newest messages on read. Never calls a model, never writes, never sends: it works the same with AI off.
 */
export async function listHotLeadsForInbox(
  runtime: Runtime,
  orgId: string,
  actor: UserActor,
  input: DyHotLeadsInput,
): Promise<DyHotLeadsResult> {
  const items = await runtime.query<readonly DyHotLeadsSourceItem[]>('crm.dy_cskh.hot_leads_source', input, {
    actor,
    orgId,
  });
  const leads: DyHotLead[] = [];
  for (const item of items) {
    const { intent, score, tier } =
      item.savedTriage ??
      computeDeterministicLeadTriage({
        language: 'vi',
        channelProvider: item.channelProvider,
        conversationKind: item.conversationKind,
        hasLinkedParty: item.hasLinkedParty,
        // A Help Center match only tells a support question from "other"; neither is a buying lead.
        hasMatchedHelpArticle: false,
        inboundMessages: item.inboundMessages,
      });
    if (tier === 'hot' && isHotLeadIntent(intent)) {
      leads.push({ conversationId: item.conversationId, intent, score });
    }
  }
  return { leads };
}

/**
 * Lists stale open deals for the workspace under caller RLS.
 * Suppression and hidden-channel email fail-closed guards are enforced directly in SQL
 * inside `crm.dy_cskh.stale_deals_list` so `ludy_app` never invokes worker-only `enter_system_context`.
 */
export async function listStaleDealsForWorkspace(
  runtime: Runtime,
  orgId: string,
  actor: UserActor,
  input: DyStaleDealsListInput,
): Promise<DyStaleDealsListResult> {
  return runtime.query<DyStaleDealsListResult>('crm.dy_cskh.stale_deals_list', input, {
    actor,
    orgId,
  });
}

/**
 * Triages stale open deals for the workspace under caller RLS (`Runtime.execute`).
 * Suppression and hidden-channel email fail-closed guards are enforced directly in SQL
 * inside `crm.dy_cskh.stale_deals_triage` so `ludy_app` never invokes worker-only `enter_system_context`.
 */
export async function triageStaleDealsForWorkspace(
  runtime: Runtime,
  orgId: string,
  actor: UserActor,
  input: DyStaleDealsTriageInput,
): Promise<DyStaleDealsTriageResult> {
  return runtime.execute<DyStaleDealsTriageResult>('crm.dy_cskh.stale_deals_triage', input, {
    actor,
    orgId,
  });
}

/**
 * Dy AI CSKH & Sales Slice 2 (#13463):
 * Drafts a personalized follow-up (email or chat) for an open stale deal.
 * - Strictly excludes closed/won/lost deals, PDPL-erased/suppressed/opted-out parties,
 *   and #13305 Email sequence pause guards without invoking the LLM.
 * - Runs metered `crm.deal_followup_draft` outside any DB transaction.
 * - Always provides a grounded deterministic VI/EN fallback when AI is off, kill-switched,
 *   budget-exhausted, busy, refused, or failed.
 * - Strictly human-in-the-loop: NEVER writes to DB and NEVER sends any outbound message.
 */
export async function draftDealFollowupForDeal(
  runtime: Runtime,
  ai: DyCskhAi,
  orgId: string,
  actor: UserActor,
  input: DyDealFollowupDraftInput,
): Promise<DyDealFollowupDraftResult> {
  const source = await runtime.query<DyDealFollowupSource>(
    'crm.dy_cskh.deal_followup_source',
    input,
    { actor, orgId },
  );

  const base = {
    dealId: source.dealId,
    dealTitle: source.dealTitle,
    partyName: source.partyName,
    partyEmail: source.partyEmail,
    amount: source.amount,
    currency: source.currency,
    idleDays: source.idleDays,
    thresholdDays: source.thresholdDays,
    channel: source.channel,
    triage: source.triage,
  };

  if (!source.eligible) {
    const blockedReason = source.blockedReason ?? 'suppressed';
    return {
      ...base,
      ai: blockedReason,
      tainted: false,
      eligible: false,
      blockedReason,
      subject: null,
      draft: null,
    };
  }

  const draftInput = {
    language: source.language,
    channel: source.channel,
    orgName: source.orgName,
    dealTitle: source.dealTitle,
    partyName: source.partyName,
    stageName: source.stageName,
    amount: source.amount,
    currency: source.currency,
    idleDays: source.idleDays,
    isStale: source.idleDays >= source.thresholdDays && source.idleDays > 0,
    expectedClose: source.expectedClose,
    recentActivities: source.recentActivities,
    recentMessages: source.recentMessages,
    latestQuote: source.latestQuote,
  };

  const deterministic = buildDeterministicDealFollowupDraft(draftInput);
  const fallback = (state: DyDealFollowupAiState): DyDealFollowupDraftResult => ({
    ...base,
    ai: state,
    tainted: false,
    eligible: true,
    blockedReason: null,
    subject: deterministic.subject,
    draft: deterministic.draft,
  });

  const ask = ai.reader?.draftDealFollowup;
  if (!ask || source.aiStopped) return fallback('off');
  if (!source.wordsAllowed) return fallback('words_off');

  const budget = ai.dealFollowupBudget ?? ai.draftBudget;
  const ticket = budget.take(orgId, actor.userId);
  if (!ticket.allowed) return fallback('busy');

  try {
    const result = await ask(draftInput);
    if (result.kind !== 'ok') return fallback('refused');
    return {
      ...base,
      ai: 'used',
      tainted: true,
      eligible: true,
      blockedReason: null,
      subject: result.subject,
      draft: result.draft,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return fallback('budget');
    console.error(
      '[dy-cskh-ai] Deal follow-up draft failed',
      error instanceof Error ? error.name : typeof error,
    );
    return fallback('failed');
  } finally {
    ticket.release();
  }
}
