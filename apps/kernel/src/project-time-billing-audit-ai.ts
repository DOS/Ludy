// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33D Slice 3 (#10494): Kernel orchestrator for metered @Vy Unbilled Time & Timesheet Auditor.
// Consumes manager-gated deterministic audit inputs built inside a read transaction under caller RLS,
// enforces forbidden/off/paused/budget/busy pre-check short-circuits strictly outside any DB transaction
// before consuming model tokens, runs metered Vy audit generation (projects.time_billing_audit) under
// withAiScope, and degrades fail-closed to deterministic VI/EN narrative. Strictly read-only: zero DB writes.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicProjectTimeBillingAudit,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectTimeBillingAuditAgentInput,
} from '@ludy/agent';
import type {
  ProjectTimeBillingAuditAiState,
  ProjectTimeBillingAuditFallbackReason,
  ProjectTimeBillingAuditResult,
} from '@ludy/kernel-contract';
import type { ProjectTimeBillingAuditSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectTimeBillingAuditAi {
  reader: Partial<Pick<InboxReader, 'projectTimeBillingAudit'>> | null;
  budget: DraftBudget;
}

export function projectTimeBillingAuditAi(
  reader: ProjectTimeBillingAuditAi['reader'],
  budget: DraftBudget,
): ProjectTimeBillingAuditAi {
  return { reader, budget };
}

export interface PrepareProjectTimeBillingAuditOptions {
  meter?: AiMeter | null | undefined;
}

export async function prepareProjectTimeBillingAudit(
  ai: ProjectTimeBillingAuditAi,
  orgId: string,
  userId: string,
  source: ProjectTimeBillingAuditSource,
  locale: 'vi' | 'en' = source.locale,
  options?: PrepareProjectTimeBillingAuditOptions,
): Promise<ProjectTimeBillingAuditResult> {
  const input: ProjectTimeBillingAuditAgentInput = {
    projectId: source.projectId,
    projectName: source.projectName,
    asOfDate: source.asOfDate,
    locale,
    financeEnabled: source.financeEnabled,
    hrEnabled: source.hrEnabled,
    truncated: source.truncated,
    overallRisk: source.overallRisk,
    metrics: source.metrics,
    flags: source.flags,
    flaggedItems: source.flaggedItems,
    recommendedActions: source.recommendedActions,
  };

  const buildResult = (
    payload: {
      summary: string;
      highlights: string[];
      recommendedActions: ProjectTimeBillingAuditResult['recommendedActions'];
    },
    sourceKind: 'ai' | 'deterministic',
    aiState: ProjectTimeBillingAuditAiState,
    fallbackReason?: ProjectTimeBillingAuditFallbackReason,
  ): ProjectTimeBillingAuditResult => ({
    projectId: source.projectId,
    projectName: source.projectName,
    asOfDate: source.asOfDate,
    locale,
    financeEnabled: source.financeEnabled,
    hrEnabled: source.hrEnabled,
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
    reason: ProjectTimeBillingAuditFallbackReason,
  ): ProjectTimeBillingAuditResult =>
    buildResult(buildDeterministicProjectTimeBillingAudit(input), 'deterministic', reason, reason);

  if (!source.aiAllowed) {
    return deterministicFallback('forbidden');
  }
  if (!ai.reader?.projectTimeBillingAudit) {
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

  const runReader = () => ai.reader!.projectTimeBillingAudit!(input);

  try {
    const out = options?.meter
      ? await withAiScope({ orgId, meter: options.meter }, runReader)
      : await runReader();

    if (out.source === 'deterministic') {
      if (out.fallbackReason === 'budget' || out.fallbackReason === 'off') {
        ticket.refund?.();
      }
      const mappedReason: ProjectTimeBillingAuditFallbackReason =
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
      '[project-time-billing-audit-ai] time billing audit failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('unavailable');
  } finally {
    ticket.release();
  }
}
