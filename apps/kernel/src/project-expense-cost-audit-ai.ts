// SPDX-License-Identifier: AGPL-3.0-only
// Wave 32C Slice 3 (#10308): Kernel orchestrator for metered @Vy Project Expense Cost & Receipt Auditor.
// Consumes manager-gated deterministic audit inputs built inside a read transaction under caller RLS,
// enforces forbidden/off/paused/budget/busy pre-check short-circuits strictly outside any DB transaction
// before consuming model tokens, runs metered Vy audit generation (projects.expense_cost_audit) under
// withAiScope, and degrades fail-closed to deterministic VI/EN narrative. Strictly read-only: zero DB writes.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicProjectExpenseCostAudit,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectExpenseCostAuditAgentInput,
} from '@ludy/agent';
import type {
  ProjectExpenseCostAuditAiState,
  ProjectExpenseCostAuditFallbackReason,
  ProjectExpenseCostAuditResult,
} from '@ludy/kernel-contract';
import type { ProjectExpenseCostAuditSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectExpenseCostAuditAi {
  reader: Partial<Pick<InboxReader, 'projectExpenseCostAudit'>> | null;
  budget: DraftBudget;
}

export function projectExpenseCostAuditAi(
  reader: ProjectExpenseCostAuditAi['reader'],
  budget: DraftBudget,
): ProjectExpenseCostAuditAi {
  return { reader, budget };
}

export interface PrepareProjectExpenseCostAuditOptions {
  meter?: AiMeter | null | undefined;
}

export async function prepareProjectExpenseCostAudit(
  ai: ProjectExpenseCostAuditAi,
  orgId: string,
  userId: string,
  source: ProjectExpenseCostAuditSource,
  locale: 'vi' | 'en' = source.locale,
  options?: PrepareProjectExpenseCostAuditOptions,
): Promise<ProjectExpenseCostAuditResult> {
  const input: ProjectExpenseCostAuditAgentInput = {
    locale,
    asOfDate: source.asOfDate,
    projectName: source.projectName,
    financeEnabled: source.financeEnabled,
    truncated: source.truncated,
    overallRisk: source.overallRisk,
    metrics: {
      currency: source.metrics.currency,
      totalExpenseCount: source.metrics.totalExpenseCount,
      scannedExpenseCount: source.metrics.scannedExpenseCount,
      totalExpenseAmount: source.metrics.totalExpenseAmount,
      unbookedCount: source.metrics.unbookedCount,
      unbookedAmount: source.metrics.unbookedAmount,
      overdueUnbookedCount: source.metrics.overdueUnbookedCount,
      overdueUnbookedAmount: source.metrics.overdueUnbookedAmount,
      pendingApprovalCount: source.metrics.pendingApprovalCount,
      pendingApprovalAmount: source.metrics.pendingApprovalAmount,
      postedCount: source.metrics.postedCount,
      postedAmount: source.metrics.postedAmount,
      rejectedOrFailedCount: source.metrics.rejectedOrFailedCount,
      rejectedOrFailedAmount: source.metrics.rejectedOrFailedAmount,
      billableCount: source.metrics.billableCount,
      billableAmount: source.metrics.billableAmount,
      unbilledPassthroughCount: source.metrics.unbilledPassthroughCount,
      unbilledPassthroughAmount: source.metrics.unbilledPassthroughAmount,
      overdueUnbilledPassthroughCount: source.metrics.overdueUnbilledPassthroughCount,
      overdueUnbilledPassthroughAmount: source.metrics.overdueUnbilledPassthroughAmount,
      billedPassthroughCount: source.metrics.billedPassthroughCount,
      billedPassthroughAmount: source.metrics.billedPassthroughAmount,
      missingVendorOrNoteCount: source.metrics.missingVendorOrNoteCount,
      budgetAmount: source.metrics.budgetAmount,
      budgetHours: source.metrics.budgetHours,
      budgetUsedPct: source.metrics.budgetUsedPct,
      laborCostAmount: source.metrics.laborCostAmount,
      totalActualCostAmount: source.metrics.totalActualCostAmount,
      netMarginAmount: source.metrics.netMarginAmount,
      marginPct: source.metrics.marginPct,
      loggedHoursWithoutCostRate: source.metrics.loggedHoursWithoutCostRate,
      hasUnconfiguredCostRate: source.metrics.hasUnconfiguredCostRate,
    },
    flags: source.flags,
    flaggedItems: source.flaggedItems,
    recommendedActions: source.recommendedActions,
  };

  const buildResult = (
    payload: {
      summary: string;
      highlights: string[];
      recommendedActions: ProjectExpenseCostAuditResult['recommendedActions'];
    },
    sourceKind: 'ai' | 'deterministic',
    aiState: ProjectExpenseCostAuditAiState,
    fallbackReason?: ProjectExpenseCostAuditFallbackReason,
  ): ProjectExpenseCostAuditResult => ({
    projectId: source.projectId,
    projectName: source.projectName,
    asOfDate: source.asOfDate,
    locale,
    financeEnabled: source.financeEnabled,
    truncated: source.truncated,
    overallRisk: source.overallRisk,
    metrics: source.metrics,
    flags: source.flags,
    flaggedItems: source.flaggedItems,
    summary: payload.summary,
    highlights: payload.highlights,
    recommendedActions: payload.recommendedActions,
    source: sourceKind,
    aiState,
    ...(fallbackReason ? { fallbackReason } : {}),
    tainted: true,
    humanApprovalRequired: true,
  });

  const deterministicFallback = (
    reason: ProjectExpenseCostAuditFallbackReason,
  ): ProjectExpenseCostAuditResult =>
    buildResult(buildDeterministicProjectExpenseCostAudit(input), 'deterministic', reason, reason);

  if (!source.aiAllowed) {
    return deterministicFallback('forbidden');
  }
  if (!ai.reader?.projectExpenseCostAudit) {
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

  const runReader = () => ai.reader!.projectExpenseCostAudit!(input);

  try {
    const out = options?.meter
      ? await withAiScope({ orgId, meter: options.meter }, runReader)
      : await runReader();

    if (out.source === 'deterministic') {
      if (out.fallbackReason === 'budget' || out.fallbackReason === 'off') {
        ticket.refund?.();
      }
      const mappedReason: ProjectExpenseCostAuditFallbackReason =
        out.fallbackReason === 'budget'
          ? 'budget'
          : out.fallbackReason === 'off'
            ? 'off'
            : out.fallbackReason === 'refused'
              ? 'refused'
              : 'unavailable';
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
      '[project-expense-cost-audit-ai] expense cost audit failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('unavailable');
  } finally {
    ticket.release();
  }
}
