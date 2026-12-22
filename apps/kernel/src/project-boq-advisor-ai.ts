// SPDX-License-Identifier: AGPL-3.0-only
// Wave 37A Slice 3 (#11828): Kernel orchestrator for metered @Vy BOQ Starter and Line-Level
// Variance / Batch Re-Tagging Advisor.
// Consumes manager-gated, PII-stripped deterministic BOQ advisor inputs loaded inside a read
// transaction under caller RLS, enforces forbidden/off/paused/budget/busy pre-check short-circuits
// strictly outside any DB transaction before consuming model tokens, runs metered Vy generation
// ('projects.boq_advisor') under withAiScope, and degrades fail-closed to 100% deterministic VI/EN
// starter rows, variance highlights, and keyword re-tag suggestions. Strictly read-only: zero DB writes.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PROJECT_BOQ_ADVISOR_AGENT,
  PROJECT_BOQ_ADVISOR_OPERATION,
  buildDeterministicProjectBoqAdvisor,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectBoqAdvisorAgentInput,
} from '@ludy/agent';
import type {
  ProjectBoqAdvisorAiState,
  ProjectBoqAdvisorFallbackReason,
  ProjectBoqAdvisorResult,
} from '@ludy/kernel-contract';
import type { ProjectBoqAdvisorInputsSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectBoqAdvisorAi {
  reader: Partial<Pick<InboxReader, 'projectBoqAdvisor'>> | null;
  budget: DraftBudget;
}

export function projectBoqAdvisorAi(
  reader: ProjectBoqAdvisorAi['reader'],
  budget: DraftBudget,
): ProjectBoqAdvisorAi {
  return { reader, budget };
}

export interface PrepareProjectBoqAdvisorOptions {
  meter?: AiMeter | null | undefined;
}

function mapAgentFallbackReason(
  reason: 'off' | 'budget' | 'refused' | 'unavailable' | undefined,
): ProjectBoqAdvisorFallbackReason {
  if (reason === 'budget') return 'budget';
  if (reason === 'off') return 'off';
  if (reason === 'refused') return 'refused';
  return 'unavailable';
}

export async function prepareProjectBoqAdvisor(
  ai: ProjectBoqAdvisorAi,
  orgId: string,
  userId: string,
  source: ProjectBoqAdvisorInputsSource,
  locale: 'vi' | 'en' = source.locale,
  options?: PrepareProjectBoqAdvisorOptions,
): Promise<ProjectBoqAdvisorResult> {
  const input: ProjectBoqAdvisorAgentInput = {
    locale,
    mode: source.mode,
    asOfDate: source.asOfDate,
    projectName: source.projectName,
    projectDescription: source.projectDescription,
    milestoneNames: source.milestoneNames,
    taskTitles: source.taskTitles,
    existingLineCodes: source.existingLineCodes,
    truncated: source.truncated,
    metrics: { ...source.metrics },
    flags: source.flags,
    budgetLines: source.budgetLines,
    untaggedItems: source.untaggedItems,
    deterministicStarterRows: source.deterministicStarterRows,
    deterministicRetagSuggestions: source.deterministicRetagSuggestions,
    deterministicRecommendedActions: source.deterministicRecommendedActions,
  };

  const buildResult = (
    payload: {
      summary: string;
      highlights: string[];
      starterRows: ProjectBoqAdvisorResult['starterRows'];
      retagSuggestions: ProjectBoqAdvisorResult['retagSuggestions'];
      recommendedActions: ProjectBoqAdvisorResult['recommendedActions'];
    },
    sourceKind: 'ai' | 'deterministic',
    aiState: ProjectBoqAdvisorAiState,
    fallbackReason?: ProjectBoqAdvisorFallbackReason,
  ): ProjectBoqAdvisorResult => ({
    projectId: source.projectId,
    projectName: source.projectName,
    mode: source.mode,
    asOfDate: source.asOfDate,
    locale,
    truncated: source.truncated,
    metrics: source.metrics,
    flags: source.flags,
    starterRows: payload.starterRows,
    retagSuggestions: payload.retagSuggestions,
    recommendedActions: payload.recommendedActions,
    agent: PROJECT_BOQ_ADVISOR_AGENT,
    operation: PROJECT_BOQ_ADVISOR_OPERATION,
    summary: payload.summary,
    highlights: payload.highlights,
    source: sourceKind,
    aiState,
    ...(fallbackReason ? { fallbackReason } : {}),
    tainted: true,
    humanApprovalRequired: true,
  });

  const deterministicFallback = (
    reason: ProjectBoqAdvisorFallbackReason,
  ): ProjectBoqAdvisorResult =>
    buildResult(buildDeterministicProjectBoqAdvisor(input), 'deterministic', reason, reason);

  if (!source.aiAllowed) {
    return deterministicFallback('forbidden');
  }
  if (!ai.reader?.projectBoqAdvisor) {
    return deterministicFallback('off');
  }
  if (source.aiStopped) {
    return deterministicFallback('paused');
  }
  if (source.aiBudgetSpent) {
    return deterministicFallback('budget');
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return deterministicFallback('busy');
  }

  const runReader = () => ai.reader!.projectBoqAdvisor!(input);

  try {
    const out = options?.meter
      ? await withAiScope({ orgId, meter: options.meter }, runReader)
      : await runReader();

    if (out.source === 'deterministic') {
      if (out.fallbackReason === 'budget' || out.fallbackReason === 'off') {
        ticket.refund?.();
      }
      const mappedReason = mapAgentFallbackReason(out.fallbackReason);
      return buildResult(out, 'deterministic', mappedReason, mappedReason);
    }

    return buildResult(out, 'ai', 'used');
  } catch (error: unknown) {
    ticket.refund?.();
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof AiBudgetExhaustedError) {
      return deterministicFallback('budget');
    }
    console.error(
      '[project-boq-advisor-ai] boq advisor failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('unavailable');
  } finally {
    ticket.release();
  }
}
