// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36C Slice 3 (#11387): Kernel orchestrator for metered @Vy Project Cost-Control Auditor.
// Consumes manager-gated deterministic cost-control audit inputs loaded inside a read transaction
// under caller RLS, enforces forbidden/off/paused/budget/busy pre-check short-circuits strictly
// outside any DB transaction before consuming model tokens, runs metered Vy audit generation
// (projects.cost_control_audit) under withAiScope, and degrades fail-closed to deterministic
// VI/EN narrative. Strictly read-only: zero DB writes.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PROJECT_COST_CONTROL_AUDIT_AGENT,
  PROJECT_COST_CONTROL_AUDIT_OPERATION,
  buildDeterministicProjectCostControlAudit,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectCostControlAuditAgentInput,
} from '@ludy/agent';
import type {
  ProjectCostControlAiState,
  ProjectCostControlAuditResult,
  ProjectCostControlFallbackReason,
} from '@ludy/kernel-contract';
import type { ProjectCostControlAuditSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectCostControlAuditAi {
  reader: Partial<Pick<InboxReader, 'projectCostControlAudit'>> | null;
  budget: DraftBudget;
}

export function projectCostControlAuditAi(
  reader: ProjectCostControlAuditAi['reader'],
  budget: DraftBudget,
): ProjectCostControlAuditAi {
  return { reader, budget };
}

export interface PrepareProjectCostControlAuditOptions {
  meter?: AiMeter | null | undefined;
}

function mapAgentFallbackReason(
  reason: 'off' | 'budget' | 'refused' | 'unavailable' | undefined,
): ProjectCostControlFallbackReason {
  if (reason === 'budget') return 'budget';
  if (reason === 'off') return 'off';
  if (reason === 'refused') return 'refused';
  return 'unavailable';
}

export async function prepareProjectCostControlAudit(
  ai: ProjectCostControlAuditAi,
  orgId: string,
  userId: string,
  source: ProjectCostControlAuditSource,
  locale: 'vi' | 'en' = source.locale,
  options?: PrepareProjectCostControlAuditOptions,
): Promise<ProjectCostControlAuditResult> {
  const input: ProjectCostControlAuditAgentInput = {
    locale,
    asOfDate: source.asOfDate,
    projectName: source.projectName,
    financeEnabled: source.financeEnabled,
    truncated: source.truncated,
    overallRisk: source.overallRisk,
    metrics: { ...source.metrics },
    flags: source.flags,
    flaggedAdvances: source.flaggedAdvances,
    flaggedMaterials: source.flaggedMaterials,
    duplicatePairs: source.duplicatePairs,
    recommendedActions: source.recommendedActions,
  };

  const buildResult = (
    payload: {
      summary: string;
      highlights: string[];
      recommendedActions: ProjectCostControlAuditResult['recommendedActions'];
    },
    sourceKind: 'ai' | 'deterministic',
    aiState: ProjectCostControlAiState,
    fallbackReason?: ProjectCostControlFallbackReason,
  ): ProjectCostControlAuditResult => ({
    projectId: source.projectId,
    projectName: source.projectName,
    asOfDate: source.asOfDate,
    locale,
    financeEnabled: source.financeEnabled,
    truncated: source.truncated,
    overallRisk: source.overallRisk,
    metrics: source.metrics,
    flags: source.flags,
    flaggedAdvances: source.flaggedAdvances,
    flaggedMaterials: source.flaggedMaterials,
    duplicatePairs: source.duplicatePairs,
    agent: PROJECT_COST_CONTROL_AUDIT_AGENT,
    operation: PROJECT_COST_CONTROL_AUDIT_OPERATION,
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
    reason: ProjectCostControlFallbackReason,
  ): ProjectCostControlAuditResult =>
    buildResult(buildDeterministicProjectCostControlAudit(input), 'deterministic', reason, reason);

  if (!source.aiAllowed) {
    return deterministicFallback('forbidden');
  }
  if (!ai.reader?.projectCostControlAudit) {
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

  const runReader = () => ai.reader!.projectCostControlAudit!(input);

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
      '[project-cost-control-audit-ai] cost control audit failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('unavailable');
  } finally {
    ticket.release();
  }
}
