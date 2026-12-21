// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36A Slice 3 (#11108): Kernel orchestrator for metered @Vy Subcontractor Brief Drafter &
// Pre-Acceptance Delivery Auditor.
// Consumes manager-gated read-only source data loaded inside a read transaction under caller RLS,
// enforces forbidden/off/paused/budget/busy pre-check short-circuits strictly outside any DB
// transaction before consuming model tokens, runs metered @Vy generation under
// 'projects.work_order_audit' (withAiScope), and degrades fail-closed to deterministic VI/EN
// output (including the full deterministic decimal.js risk engine). Strictly read-only: zero writes.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PROJECT_WORK_ORDER_AUDIT_AGENT,
  PROJECT_WORK_ORDER_AUDIT_OPERATION,
  buildDeterministicWorkOrderBrief,
  buildDeterministicWorkOrderSubmissionAudit,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type WorkOrderBriefDraftAgentInput,
  type WorkOrderSubmissionAuditAgentInput,
} from '@ludy/agent';
import type {
  ProjectWorkOrderAuditAiState,
  ProjectWorkOrderAuditFallbackReason,
  ProjectWorkOrderAuditSubmissionResult,
  ProjectWorkOrderDraftBriefResult,
} from '@ludy/kernel-contract';
import type {
  ProjectWorkOrderAuditSubmissionSource,
  ProjectWorkOrderDraftBriefSource,
} from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectWorkOrderAuditAi {
  reader:
    | Partial<Pick<InboxReader, 'projectWorkOrderBriefDraft' | 'projectWorkOrderSubmissionAudit'>>
    | null;
  budget: DraftBudget;
}

export function projectWorkOrderAuditAi(
  reader: ProjectWorkOrderAuditAi['reader'],
  budget: DraftBudget,
): ProjectWorkOrderAuditAi {
  return { reader, budget };
}

export interface PrepareProjectWorkOrderAuditOptions {
  meter?: AiMeter | null | undefined;
}

function mapAgentFallbackReason(
  reason: 'off' | 'budget' | 'refused' | 'unavailable' | undefined,
): ProjectWorkOrderAuditFallbackReason {
  if (reason === 'budget') return 'budget';
  if (reason === 'off') return 'off';
  if (reason === 'refused') return 'refused';
  return 'unavailable';
}

export async function prepareProjectWorkOrderDraftBrief(
  ai: ProjectWorkOrderAuditAi,
  orgId: string,
  userId: string,
  source: ProjectWorkOrderDraftBriefSource,
  locale: 'vi' | 'en' = source.locale,
  options?: PrepareProjectWorkOrderAuditOptions,
): Promise<ProjectWorkOrderDraftBriefResult> {
  const input: WorkOrderBriefDraftAgentInput = {
    locale,
    asOfDate: source.asOfDate,
    projectName: source.projectName,
    taskTitle: source.taskTitle,
    milestoneName: source.milestoneName,
    prompt: source.prompt,
    vendorName: source.vendorName,
    vendorKind: source.vendorKind,
    agreedAmount: source.agreedAmount,
    currency: source.currency,
    dueOn: source.dueOn,
  };

  const buildResult = (
    draft: ProjectWorkOrderDraftBriefResult['draft'],
    sourceKind: 'ai' | 'deterministic',
    aiState: ProjectWorkOrderAuditAiState,
    aiUnavailable: boolean,
    fallbackReason?: ProjectWorkOrderAuditFallbackReason,
  ): ProjectWorkOrderDraftBriefResult => ({
    projectId: source.projectId,
    asOfDate: source.asOfDate,
    locale,
    agent: PROJECT_WORK_ORDER_AUDIT_AGENT,
    operation: PROJECT_WORK_ORDER_AUDIT_OPERATION,
    draft,
    source: sourceKind,
    aiState,
    aiUnavailable,
    ...(fallbackReason ? { fallbackReason } : {}),
    tainted: true,
    humanApprovalRequired: true,
  });

  const deterministicFallback = (
    reason: ProjectWorkOrderAuditFallbackReason,
  ): ProjectWorkOrderDraftBriefResult =>
    buildResult(buildDeterministicWorkOrderBrief(input), 'deterministic', reason, true, reason);

  if (!source.aiAllowed) {
    return deterministicFallback('forbidden');
  }
  if (!ai.reader?.projectWorkOrderBriefDraft) {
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

  const runReader = () => ai.reader!.projectWorkOrderBriefDraft!(input);

  try {
    const out = options?.meter
      ? await withAiScope({ orgId, meter: options.meter }, runReader)
      : await runReader();

    if (out.source === 'deterministic') {
      if (out.fallbackReason === 'budget' || out.fallbackReason === 'off') {
        ticket.refund?.();
      }
      const mappedReason = mapAgentFallbackReason(out.fallbackReason);
      return buildResult(out.draft, 'deterministic', mappedReason, true, mappedReason);
    }

    return buildResult(out.draft, 'ai', 'ready', false);
  } catch (error: unknown) {
    if (error instanceof AiMeterMissingError) {
      ticket.refund?.();
      throw error;
    }
    if (error instanceof AiBudgetExhaustedError) {
      ticket.refund?.();
      return deterministicFallback('budget');
    }
    console.error(
      '[project-work-order-audit-ai] brief draft failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('unavailable');
  } finally {
    ticket.release();
  }
}

export async function prepareProjectWorkOrderAuditSubmission(
  ai: ProjectWorkOrderAuditAi,
  orgId: string,
  userId: string,
  source: ProjectWorkOrderAuditSubmissionSource,
  locale: 'vi' | 'en' = source.locale,
  options?: PrepareProjectWorkOrderAuditOptions,
): Promise<ProjectWorkOrderAuditSubmissionResult> {
  const input: WorkOrderSubmissionAuditAgentInput = {
    locale,
    asOfDate: source.asOfDate,
    projectName: source.projectName,
    workOrder: source.workOrder,
    submission: source.submission,
  };

  const buildResult = (
    payload: {
      overallRisk: ProjectWorkOrderAuditSubmissionResult['overallRisk'];
      metrics: ProjectWorkOrderAuditSubmissionResult['metrics'];
      flags: ProjectWorkOrderAuditSubmissionResult['flags'];
      summary: string;
      highlights: string[];
      checklistFindings: string[];
    },
    sourceKind: 'ai' | 'deterministic',
    aiState: ProjectWorkOrderAuditAiState,
    aiUnavailable: boolean,
    fallbackReason?: ProjectWorkOrderAuditFallbackReason,
  ): ProjectWorkOrderAuditSubmissionResult => ({
    projectId: source.projectId,
    workOrderId: source.workOrderId,
    submissionId: source.submissionId,
    roundNo: source.roundNo,
    asOfDate: source.asOfDate,
    locale,
    agent: PROJECT_WORK_ORDER_AUDIT_AGENT,
    operation: PROJECT_WORK_ORDER_AUDIT_OPERATION,
    overallRisk: payload.overallRisk,
    metrics: payload.metrics,
    flags: payload.flags,
    summary: payload.summary,
    highlights: payload.highlights,
    checklistFindings: payload.checklistFindings,
    source: sourceKind,
    aiState,
    aiUnavailable,
    ...(fallbackReason ? { fallbackReason } : {}),
    tainted: true,
    humanApprovalRequired: true,
  });

  const deterministicFallback = (
    reason: ProjectWorkOrderAuditFallbackReason,
  ): ProjectWorkOrderAuditSubmissionResult => {
    const det = buildDeterministicWorkOrderSubmissionAudit(input);
    return buildResult(det, 'deterministic', reason, true, reason);
  };

  if (!source.aiAllowed) {
    return deterministicFallback('forbidden');
  }
  if (!ai.reader?.projectWorkOrderSubmissionAudit) {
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

  const runReader = () => ai.reader!.projectWorkOrderSubmissionAudit!(input);

  try {
    const out = options?.meter
      ? await withAiScope({ orgId, meter: options.meter }, runReader)
      : await runReader();

    if (out.source === 'deterministic') {
      if (out.fallbackReason === 'budget' || out.fallbackReason === 'off') {
        ticket.refund?.();
      }
      const mappedReason = mapAgentFallbackReason(out.fallbackReason);
      return buildResult(out, 'deterministic', mappedReason, true, mappedReason);
    }

    return buildResult(out, 'ai', 'ready', false);
  } catch (error: unknown) {
    if (error instanceof AiMeterMissingError) {
      ticket.refund?.();
      throw error;
    }
    if (error instanceof AiBudgetExhaustedError) {
      ticket.refund?.();
      return deterministicFallback('budget');
    }
    console.error(
      '[project-work-order-audit-ai] submission audit failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('unavailable');
  } finally {
    ticket.release();
  }
}
