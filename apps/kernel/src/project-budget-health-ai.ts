// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestrator for Vy's Budget & Scope-Creep Risk Brief (Wave 17B Slice 3, Refs #8348, Refs #8338).
// Consumes the caller-scoped deterministic inputs built inside the caller's transaction, enforces kill-switch,
// viewer role, AI budget, and rate-limit guards outside any DB transaction, and always returns exact decimal.js
// metrics + 3-bullet Vietnamese/English summary even when AI is off, paused, over budget, or refused.
// Never mutates invoices or sends external messages; returns counts-only PII-free run metadata.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicProjectBudgetHealthBrief,
  type InboxReader,
  type ProjectBudgetHealthBriefAgentInput,
} from '@ludy/agent';
import type { ProjectBudgetHealthAiState, ProjectBudgetHealthBriefResult } from '@ludy/kernel-contract';
import type { ProjectBudgetHealthInputsSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectBudgetHealthAi {
  reader: Pick<InboxReader, 'projectBudgetHealthBrief'> | null;
  budget: DraftBudget;
}

export function projectBudgetHealthAi(
  reader: ProjectBudgetHealthAi['reader'],
  budget: DraftBudget,
): ProjectBudgetHealthAi {
  return { reader, budget };
}

function buildResult(
  source: ProjectBudgetHealthInputsSource,
  payload: {
    riskStatus: ProjectBudgetHealthBriefResult['riskStatus'];
    aiState: ProjectBudgetHealthAiState;
    usedAi: boolean;
    tainted: boolean;
    summaryBullets: [string, string, string];
    narrative: string;
    draftSuggestion: string | null;
  },
): ProjectBudgetHealthBriefResult {
  return {
    projectId: source.project.id,
    projectName: source.project.name,
    clientPartyId: source.project.clientPartyId,
    riskStatus: payload.riskStatus,
    aiState: payload.aiState,
    usedAi: payload.usedAi,
    tainted: payload.tainted,
    metrics: source.metrics,
    summaryBullets: payload.summaryBullets,
    narrative: payload.narrative,
    draftSuggestion: payload.draftSuggestion,
    suggestedInvoiceRef: source.suggestedInvoiceRef,
    runMeta: {
      periodCount: source.periodCount,
      overdueTaskCount: source.metrics.overdueTaskCount,
      milestoneCount: source.milestoneLabels.length,
      usedAi: payload.usedAi,
    },
  };
}

export async function prepareProjectBudgetHealthBrief(
  ai: ProjectBudgetHealthAi,
  orgId: string,
  userId: string,
  source: ProjectBudgetHealthInputsSource,
  language: 'vi' | 'en' = 'vi',
): Promise<ProjectBudgetHealthBriefResult> {
  // Pass exact code-computed decimal.js metrics into Vy; manager-only cost/margin fields are populated
  // upstream in projects.budget.health_inputs only when canManageProject is true.
  const agentInput: ProjectBudgetHealthBriefAgentInput = {
    language,
    projectName: source.project.name,
    milestoneLabels: source.milestoneLabels,
    metrics: {
      billingMode: source.metrics.billingMode,
      currency: source.metrics.currency,
      budgetAmount: source.metrics.budgetAmount,
      spentAmount: source.metrics.spentAmount,
      invoicedAmount: source.metrics.invoicedAmount,
      unbilledAmount: source.metrics.unbilledAmount,
      burnPct: source.metrics.burnPct,
      budgetHours: source.metrics.budgetHours,
      billableHours: source.metrics.billableHours,
      nonBillableHours: source.metrics.nonBillableHours,
      totalHours: source.metrics.totalHours,
      hoursBurnPct: source.metrics.hoursBurnPct,
      nonBillableRatioPct: source.metrics.nonBillableRatioPct,
      currentRolloverHours: source.metrics.currentRolloverHours,
      currentRolloverAmount: source.metrics.currentRolloverAmount,
      overageWarning: source.metrics.overageWarning,
      overdueTaskCount: source.metrics.overdueTaskCount,
      openTaskCount: source.metrics.openTaskCount,
      scopeCreepSignal: source.metrics.scopeCreepSignal,
      scopeCreepReasons: source.metrics.scopeCreepReasons,
      ...(source.metrics.totalActualCostAmount !== undefined
        ? {
            totalActualCostAmount: source.metrics.totalActualCostAmount,
            laborCostAmount: source.metrics.laborCostAmount,
            expenseTotalAmount: source.metrics.expenseTotalAmount,
            grossMarginAmount: source.metrics.grossMarginAmount,
            grossMarginPct: source.metrics.grossMarginPct,
            weeklyBurnRateAmount: source.metrics.weeklyBurnRateAmount,
            estimatedRunwayWeeks: source.metrics.estimatedRunwayWeeks,
            marginStatus: source.metrics.marginStatus,
          }
        : {}),
    },
  };
  const deterministic = buildDeterministicProjectBudgetHealthBrief(agentInput);
  const fallback = (aiState: ProjectBudgetHealthAiState): ProjectBudgetHealthBriefResult =>
    buildResult(source, {
      ...deterministic,
      aiState,
      usedAi: false,
      tainted: false,
    });

  if (!ai.reader) return fallback('off');
  if (source.aiStopped) return fallback('paused');
  if (!source.aiAllowed) return fallback('forbidden');
  if (source.aiBudgetSpent) return fallback('budget');

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return fallback('busy');

  try {
    const out = await ai.reader.projectBudgetHealthBrief(agentInput);
    return buildResult(source, {
      riskStatus: out.riskStatus,
      aiState: out.aiState,
      usedAi: out.usedAi,
      tainted: out.tainted,
      summaryBullets: out.summaryBullets,
      narrative: out.narrative,
      draftSuggestion: out.draftSuggestion,
    });
  } catch (error: unknown) {
    if (error instanceof AiMeterMissingError) {
      ticket.refund?.();
      throw error;
    }
    if (error instanceof AiBudgetExhaustedError) {
      return fallback('budget');
    }
    console.error('[project-budget-health-ai] brief failed', error instanceof Error ? error.name : typeof error);
    return fallback('failed');
  } finally {
    ticket.release();
  }
}
