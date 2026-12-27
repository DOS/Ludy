// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Dy's hot-lead "why hot" brief and approval-gated follow-up draft (#13109, Wave J2):
// Reads minimal org-scoped facts via crm.lead_scoring.ai_source under RLS (which enforces
// ludy_kernel.global_kill_switch_on('ai'), org/module kill_switch rows, and conversation_setting.auto_draft),
// then calls InboxReader outside any DB transaction through DraftBudget + AI budget meter.
// The model receives ZERO customer PII, org names, deal titles, scores, dates, or URLs;
// deterministic VI/EN templates guarantee 100% AI-off parity. Always returns approvalRequired: true.
import {
  AiBudgetExhaustedError,
  buildFallbackLeadScoreFollowup,
  composeLeadScoreFollowup,
  recommendedLeadScoreAction,
  type InboxReader,
  type LeadScoreFollowupFacts,
} from '@ludy/agent';
import {
  LEAD_SCORE_SURGE_DELTA_MIN,
  type LeadScoreAiOutcome,
  type LeadScoreSuggestFollowupInput,
  type LeadScoreSuggestFollowupResult,
} from '@ludy/kernel-contract';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import type { LeadScoreAiSource } from '@ludy/mod-crm';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface LeadScoringAi {
  reader: Partial<Pick<InboxReader, 'leadScoreFollowupWords'>> | null;
  budget: DraftBudget;
}

export function leadScoringAi(reader: LeadScoringAi['reader'], budget: DraftBudget): LeadScoringAi {
  return { reader, budget };
}

export async function suggestLeadScoreFollowupForParty(
  runtime: Runtime,
  ai: LeadScoringAi,
  orgId: string,
  actor: UserActor,
  input: LeadScoreSuggestFollowupInput,
): Promise<LeadScoreSuggestFollowupResult> {
  const source = await runtime.query<LeadScoreAiSource>(
    'crm.lead_scoring.ai_source',
    input,
    { actor, orgId },
  );

  const facts: LeadScoreFollowupFacts = {
    locale: source.locale,
    orgName: source.orgName,
    partyName: source.partyName,
    score: source.score,
    scoreDelta: source.scoreDelta,
    tier: source.tier,
    topFactors: source.topFactors,
    latestDealTitle: source.latestDealTitle,
    hasOpenDeal: source.hasOpenDeal,
    hasConversation: source.hasConversation,
    hasEmail: source.hasEmail,
    hasPhone: source.hasPhone,
  };

  const fallback = (state: LeadScoreAiOutcome): LeadScoreSuggestFollowupResult => {
    const built = buildFallbackLeadScoreFollowup(facts);
    return {
      ai: state,
      tainted: false,
      partyId: source.partyId,
      partyName: source.partyName,
      score: source.score,
      scoreDelta: source.scoreDelta,
      tier: source.tier,
      whyHotBrief: built.whyHotBrief,
      suggestedAction: built.suggestedAction,
      draftSubject: built.draftSubject,
      draftBody: built.draftBody,
      suggestedTaskTitle: built.suggestedTaskTitle,
      approvalRequired: true,
    };
  };

  if (source.aiBlocked || !ai.reader?.leadScoreFollowupWords) return fallback('off');
  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) return fallback('busy');

  try {
    const suggestedAction = recommendedLeadScoreAction(facts);
    const result = await ai.reader.leadScoreFollowupWords(
      {
        locale: source.locale,
        tier: source.tier,
        surging: source.scoreDelta >= LEAD_SCORE_SURGE_DELTA_MIN,
        topSignalTypes: source.topFactors.slice(0, 5).map((f) => f.signalType),
        suggestedAction,
        hasOpenDeal: source.hasOpenDeal,
        hasConversation: source.hasConversation,
        hasEmail: source.hasEmail,
        hasPhone: source.hasPhone,
      },
      [source.orgName, source.partyName, ...(source.latestDealTitle ? [source.latestDealTitle] : [])],
    );
    if (result.kind === 'none') {
      console.error(`[lead-scoring-ai] followup wording refused: ${result.code}`);
      return fallback('refused');
    }
    const composed = composeLeadScoreFollowup(facts, result.words);
    return {
      ai: 'used',
      tainted: true,
      partyId: source.partyId,
      partyName: source.partyName,
      score: source.score,
      scoreDelta: source.scoreDelta,
      tier: source.tier,
      whyHotBrief: composed.whyHotBrief,
      suggestedAction: composed.suggestedAction,
      draftSubject: composed.draftSubject,
      draftBody: composed.draftBody,
      suggestedTaskTitle: composed.suggestedTaskTitle,
      approvalRequired: true,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return fallback('budget');
    console.error('[lead-scoring-ai] followup wording failed', error instanceof Error ? error.name : typeof error);
    return fallback('failed');
  } finally {
    ticket.release();
  }
}
