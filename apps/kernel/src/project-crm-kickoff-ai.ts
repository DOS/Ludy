// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestrator for @Vy CRM Quote Scope-to-Plan Kickoff Advisor (Wave 32A Slice 3, #10315).
// Consumes caller-scoped read-only source from projects.project.crm_kickoff_plan_source,
// enforces viewer/read-only denial, empty lines, kill-switch, monthly AI budget, AI-off, and per-user DraftBudget
// outside any DB transaction, runs metered Vy generation (projects.crm_kickoff_plan) under withAiScope,
// and degrades cleanly to the 100% deterministic VI/EN kickoff plan.
// Strictly read-only proposal: zero DB mutations; always returns humanApprovalRequired: true.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicProjectCrmKickoffPlan,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectCrmKickoffPlanAgentInput,
} from '@ludy/agent';
import type {
  ProjectCrmKickoffPlanAiState,
  ProjectCrmKickoffPlanFallbackReason,
  ProjectCrmKickoffPlanResult,
} from '@ludy/kernel-contract';
import type { ProjectCrmKickoffPlanSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectCrmKickoffAi {
  reader: Partial<Pick<InboxReader, 'projectCrmKickoffPlan'>> | null;
  budget: DraftBudget;
}

export function projectCrmKickoffAi(
  reader: ProjectCrmKickoffAi['reader'],
  budget: DraftBudget,
): ProjectCrmKickoffAi {
  return { reader, budget };
}

export interface PrepareProjectCrmKickoffPlanOptions {
  meter?: AiMeter | null | undefined;
}

function mapAiStateToFallbackReason(state: ProjectCrmKickoffPlanAiState): ProjectCrmKickoffPlanFallbackReason {
  switch (state) {
    case 'off':
      return 'ai_off';
    case 'paused':
      return 'paused';
    case 'budget':
      return 'budget';
    case 'busy':
      return 'busy';
    case 'refused':
      return 'refused';
    case 'empty':
      return 'empty';
    case 'forbidden':
      return 'forbidden';
    case 'failed':
    case 'used':
      return 'failed';
  }
}

export async function prepareProjectCrmKickoffPlan(
  ai: ProjectCrmKickoffAi,
  orgId: string,
  userId: string,
  source: ProjectCrmKickoffPlanSource,
  language: 'vi' | 'en' = 'vi',
  options?: PrepareProjectCrmKickoffPlanOptions,
): Promise<ProjectCrmKickoffPlanResult> {
  const input: ProjectCrmKickoffPlanAgentInput = {
    language,
    todayVn: source.todayVn,
    projectName: source.projectName,
    projectStartOn: source.projectStartOn,
    projectTargetOn: source.projectTargetOn,
    quoteNumber: source.quoteNumber,
    quoteStatus: source.quoteStatus,
    quoteExpired: source.quoteExpired,
    quoteValidUntil: source.quoteValidUntil,
    dealTitle: source.dealTitle,
    clientName: source.clientName,
    currency: source.currency,
    subtotal: source.subtotal,
    total: source.total,
    notes: source.notes,
    terms: source.terms,
    lines: source.lines,
    truncatedLinesCount: source.truncatedLinesCount,
    existingMilestoneNames: source.existingMilestoneNames,
    playbooks: source.playbooks,
  };

  const baseMeta = {
    projectId: source.projectId,
    quoteId: source.quoteId,
    quoteNumber: source.quoteNumber,
    dealId: source.dealId,
    clientName: source.clientName,
    currency: source.currency,
    language,
    asOfDate: source.todayVn,
    truncatedLinesCount: source.truncatedLinesCount,
    existingMilestoneNames: source.existingMilestoneNames,
    humanApprovalRequired: true as const,
  };

  const deterministicFallback = (
    aiState: ProjectCrmKickoffPlanAiState,
    fallbackReason: ProjectCrmKickoffPlanFallbackReason = mapAiStateToFallbackReason(aiState),
  ): ProjectCrmKickoffPlanResult => {
    const det = buildDeterministicProjectCrmKickoffPlan(input);
    return {
      ...baseMeta,
      aiState,
      source: 'deterministic',
      fallbackReason,
      tainted: false,
      summary: det.summary,
      milestones: det.milestones,
      kickoffRisks: det.kickoffRisks,
      onboardingChecklist: det.onboardingChecklist,
      recommendedPlaybook: det.recommendedPlaybook,
    };
  };

  // Short-circuit BEFORE spending tokens or consuming DraftBudget:
  // forbidden -> empty -> paused -> budget -> off -> busy.
  if (!source.aiAllowed) {
    return deterministicFallback('forbidden', 'forbidden');
  }
  if (source.lines.length === 0) {
    return deterministicFallback('empty', 'empty');
  }
  if (source.aiStopped) {
    return deterministicFallback('paused', 'paused');
  }
  if (source.aiBudgetSpent) {
    return deterministicFallback('budget', 'budget');
  }
  if (!ai.reader?.projectCrmKickoffPlan) {
    return deterministicFallback('off', 'ai_off');
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return deterministicFallback('busy', 'busy');
  }

  const runReader = () => ai.reader!.projectCrmKickoffPlan!(input);

  try {
    const out = options?.meter
      ? await withAiScope({ orgId, meter: options.meter }, runReader)
      : await runReader();

    if (out.source === 'deterministic') {
      const reason: ProjectCrmKickoffPlanFallbackReason = out.fallbackReason ?? 'failed';
      if (reason === 'budget' || reason === 'ai_off' || reason === 'empty' || reason === 'paused') {
        ticket.refund?.();
      }
      const mappedState: ProjectCrmKickoffPlanAiState =
        reason === 'ai_off'
          ? 'off'
          : reason === 'budget'
            ? 'budget'
            : reason === 'empty'
              ? 'empty'
              : reason === 'paused'
                ? 'paused'
                : reason === 'busy'
                  ? 'busy'
                  : reason === 'forbidden'
                    ? 'forbidden'
                    : reason === 'refused'
                      ? 'refused'
                      : 'failed';
      return {
        ...baseMeta,
        aiState: mappedState,
        source: 'deterministic',
        fallbackReason: reason,
        tainted: false,
        summary: out.summary,
        milestones: out.milestones,
        kickoffRisks: out.kickoffRisks,
        onboardingChecklist: out.onboardingChecklist,
        recommendedPlaybook: out.recommendedPlaybook,
      };
    }

    return {
      ...baseMeta,
      aiState: 'used',
      source: 'ai',
      tainted: true,
      summary: out.summary,
      milestones: out.milestones,
      kickoffRisks: out.kickoffRisks,
      onboardingChecklist: out.onboardingChecklist,
      recommendedPlaybook: out.recommendedPlaybook,
    };
  } catch (error) {
    if (error instanceof AiMeterMissingError) throw error;
    if (error instanceof AiBudgetExhaustedError) {
      ticket.refund?.();
      return deterministicFallback('budget', 'budget');
    }
    ticket.refund?.();
    console.error(
      '[project-crm-kickoff-ai] failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('failed', 'failed');
  } finally {
    ticket.release();
  }
}
