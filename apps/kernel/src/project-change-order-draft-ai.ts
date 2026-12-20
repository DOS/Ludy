// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33B Slice 3 (#10549): Kernel orchestrator for metered @Vy Scope Creep Detector & Change-Order Drafter.
// Consumes manager-gated deterministic scope signals built inside a read transaction under caller RLS,
// enforces forbidden/empty/off/paused/budget/busy pre-check short-circuits strictly outside any DB transaction
// before consuming model tokens, runs metered Vy draft generation (projects.change_order_draft) under
// withAiScope, and degrades fail-closed to deterministic VI/EN narrative and draft. Strictly read-only: zero DB writes.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicProjectChangeOrderDraft,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectChangeOrderDraftAgentInput,
} from '@ludy/agent';
import type {
  ProjectChangeOrderDraftAiState,
  ProjectChangeOrderDraftFallbackReason,
  ProjectChangeOrderVyDraftResult,
} from '@ludy/kernel-contract';
import type { ProjectChangeOrderDraftSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectChangeOrderDraftAi {
  reader: Partial<Pick<InboxReader, 'projectChangeOrderDraft'>> | null;
  budget: DraftBudget;
}

export function projectChangeOrderDraftAi(
  reader: ProjectChangeOrderDraftAi['reader'],
  budget: DraftBudget,
): ProjectChangeOrderDraftAi {
  return { reader, budget };
}

export interface PrepareProjectChangeOrderDraftOptions {
  meter?: AiMeter | null | undefined;
}

export async function prepareProjectChangeOrderDraft(
  ai: ProjectChangeOrderDraftAi,
  orgId: string,
  userId: string,
  source: ProjectChangeOrderDraftSource,
  locale: 'vi' | 'en' = source.locale,
  options?: PrepareProjectChangeOrderDraftOptions,
): Promise<ProjectChangeOrderVyDraftResult> {
  const input: ProjectChangeOrderDraftAgentInput = {
    projectId: source.projectId,
    projectName: source.projectName,
    asOfDate: source.asOfDate,
    locale,
    currency: source.currency,
    metrics: source.metrics,
    signals: source.signals,
    overrunTasks: source.overrunTasks,
    overdueMilestones: source.overdueMilestones,
    portalFeedback: source.portalFeedback,
    existingChangeOrders: source.existingChangeOrders,
  };

  const buildResult = (
    payload: {
      summary: string;
      draft: ProjectChangeOrderVyDraftResult['draft'];
    },
    sourceKind: 'ai' | 'deterministic',
    aiState: ProjectChangeOrderDraftAiState,
    fallbackReason?: ProjectChangeOrderDraftFallbackReason,
  ): ProjectChangeOrderVyDraftResult => ({
    projectId: source.projectId,
    projectName: source.projectName,
    asOfDate: source.asOfDate,
    locale,
    currency: source.currency,
    metrics: source.metrics,
    signals: source.signals,
    overrunTasks: source.overrunTasks,
    overdueMilestones: source.overdueMilestones,
    portalFeedback: source.portalFeedback,
    existingChangeOrders: source.existingChangeOrders,
    summary: payload.summary,
    draft: payload.draft,
    source: sourceKind,
    aiState,
    ...(fallbackReason ? { fallbackReason } : {}),
    tainted: true,
    humanApprovalRequired: true,
  });

  const deterministicFallback = (
    reason: ProjectChangeOrderDraftFallbackReason,
  ): ProjectChangeOrderVyDraftResult =>
    buildResult(buildDeterministicProjectChangeOrderDraft(input), 'deterministic', reason, reason);

  if (!source.aiAllowed) {
    return deterministicFallback('forbidden');
  }
  if (source.signals.length === 0) {
    return deterministicFallback('empty');
  }
  if (!ai.reader?.projectChangeOrderDraft) {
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

  const runReader = () => ai.reader!.projectChangeOrderDraft!(input);

  try {
    const out = options?.meter
      ? await withAiScope({ orgId, meter: options.meter }, runReader)
      : await runReader();

    if (out.source === 'deterministic') {
      if (
        out.fallbackReason === 'budget' ||
        out.fallbackReason === 'off' ||
        out.fallbackReason === 'empty'
      ) {
        ticket.refund?.();
      }
      const mappedReason: ProjectChangeOrderDraftFallbackReason =
        out.fallbackReason === 'empty'
          ? 'empty'
          : out.fallbackReason === 'budget'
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
    if (error instanceof AiMeterMissingError) {
      ticket.refund?.();
      throw error;
    }
    if (error instanceof AiBudgetExhaustedError) {
      ticket.refund?.();
      return deterministicFallback('budget');
    }
    console.error(
      '[project-change-order-draft-ai] scope creep draft failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('unavailable');
  } finally {
    ticket.release();
  }
}
