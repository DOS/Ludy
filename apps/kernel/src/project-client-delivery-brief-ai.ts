// SPDX-License-Identifier: AGPL-3.0-only
// Kernel AI orchestrator for Wave 33A Slice 3 (#10461):
// Metered @Vy Client Account Delivery & Renewal Brief ('projects.client_delivery_brief').
//
// Strictly read-only, executed outside any DB transaction:
//   - Receives allowlisted source from projects.project.client_delivery_brief_source.
//   - Short-circuits forbidden / empty / paused / budget / off / busy BEFORE spending model tokens.
//   - Wraps the metered call in withAiScope when a meter is provided (and respects ambient scope).
//   - Refunds DraftBudget ticket on non-spend fallbacks or provider errors.
//   - Always returns tainted: true and humanApprovalRequired: true; zero DB writes and zero auto-send.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicProjectClientDeliveryBrief,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectClientDeliveryBriefFallbackReason,
  type ProjectClientDeliveryBriefInput,
} from '@ludy/agent';
import type {
  ProjectClientDeliveryBriefAiState,
  ProjectClientDeliveryBriefLocale,
  ProjectClientDeliveryBriefResult,
} from '@ludy/kernel-contract';
import type { ProjectClientDeliveryBriefSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectClientDeliveryBriefAi {
  reader: Partial<Pick<InboxReader, 'projectClientDeliveryBrief'>> | null;
  budget: DraftBudget;
}

export function projectClientDeliveryBriefAi(
  reader: Partial<Pick<InboxReader, 'projectClientDeliveryBrief'>> | null,
  budget: DraftBudget,
): ProjectClientDeliveryBriefAi {
  return { reader, budget };
}

export interface PrepareProjectClientDeliveryBriefOptions {
  locale?: ProjectClientDeliveryBriefLocale | undefined;
  meter?: AiMeter | null | undefined;
}

function mapFallbackReasonToAiState(
  reason: ProjectClientDeliveryBriefFallbackReason | undefined,
): ProjectClientDeliveryBriefAiState {
  if (reason === 'empty') return 'empty';
  if (reason === 'forbidden') return 'forbidden';
  if (reason === 'ai_off') return 'off';
  if (reason === 'paused') return 'paused';
  if (reason === 'budget_exceeded') return 'budget';
  if (reason === 'busy') return 'busy';
  if (reason === 'refused') return 'refused';
  return 'failed';
}

export async function prepareProjectClientDeliveryBrief(
  ai: ProjectClientDeliveryBriefAi,
  orgId: string,
  userId: string,
  source: ProjectClientDeliveryBriefSource,
  options: PrepareProjectClientDeliveryBriefOptions = {},
): Promise<ProjectClientDeliveryBriefResult> {
  const locale: ProjectClientDeliveryBriefLocale = options.locale ?? 'vi';

  if (source.aiAllowed === false) {
    const built = buildDeterministicProjectClientDeliveryBrief(
      {
        locale,
        today: source.todayVn,
        partyName: '',
        totalVisible: 0,
        counts: { active: 0, onHold: 0, done: 0, archived: 0 },
        projects: [],
      },
      'forbidden',
    );
    return {
      partyId: source.partyId,
      locale,
      aiState: 'forbidden',
      source: 'deterministic',
      fallbackReason: 'forbidden',
      healthVerdict: built.healthVerdict,
      renewalReadiness: built.renewalReadiness,
      summary: built.summary,
      highlights: built.highlights,
      risks: built.risks,
      nextSteps: built.nextSteps,
      metrics: built.metrics,
      tainted: true,
      humanApprovalRequired: true,
    };
  }

  const input: ProjectClientDeliveryBriefInput = {
    locale,
    today: source.todayVn,
    partyName: source.partyName,
    totalVisible: source.totalVisible,
    counts: source.counts,
    projects: source.projects.map((p) => ({
      id: p.id,
      name: p.name,
      status: p.status,
      healthStatus: p.healthStatus,
      targetOn: p.targetOn,
      nextDueOn: p.nextDueOn,
      isOverdue: p.isOverdue,
      progressPct: p.progressPct,
      taskCount: p.taskCount,
      openTaskCount: p.openTaskCount,
      doneTaskCount: p.doneTaskCount,
      overdueTaskCount: p.overdueTaskCount,
      milestoneCount: p.milestoneCount,
      completedMilestoneCount: p.completedMilestoneCount,
      overdueMilestoneCount: p.overdueMilestoneCount,
      upcomingMilestones: p.upcomingMilestones.map((ms) => ({
        name: ms.name,
        targetOn: ms.targetOn,
        isOverdue: ms.isOverdue,
      })),
      hasLivePortal: p.hasLivePortal,
      pendingPortalDocCount: p.pendingPortalDocCount,
      awaitingReviewPortalDocCount: p.awaitingReviewPortalDocCount,
      overduePortalDocCount: p.overduePortalDocCount,
      pendingDeliverableApprovalCount: p.pendingDeliverableApprovalCount,
      changesRequestedDeliverableCount: p.changesRequestedDeliverableCount,
      handoverStatus: p.handoverStatus,
      handoverCompleted: p.handoverCompleted,
    })),
  };

  const fallback = (
    aiState: ProjectClientDeliveryBriefAiState,
    fallbackReason: ProjectClientDeliveryBriefFallbackReason,
  ): ProjectClientDeliveryBriefResult => {
    const built = buildDeterministicProjectClientDeliveryBrief(input, fallbackReason);
    return {
      partyId: source.partyId,
      locale,
      aiState,
      source: 'deterministic',
      fallbackReason,
      healthVerdict: built.healthVerdict,
      renewalReadiness: built.renewalReadiness,
      summary: built.summary,
      highlights: built.highlights,
      risks: built.risks,
      nextSteps: built.nextSteps,
      metrics: built.metrics,
      tainted: true,
      humanApprovalRequired: true,
    };
  };

  if (source.projects.length === 0 && source.totalVisible === 0) {
    return fallback('empty', 'empty');
  }
  if (source.aiStopped) {
    return fallback('paused', 'paused');
  }
  if (source.aiBudgetSpent) {
    return fallback('budget', 'budget_exceeded');
  }
  if (!ai.reader?.projectClientDeliveryBrief) {
    return fallback('off', 'ai_off');
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return fallback('busy', 'busy');
  }

  const runReader = () => ai.reader!.projectClientDeliveryBrief!(input);

  try {
    const out = options.meter
      ? await withAiScope({ orgId, meter: options.meter }, runReader)
      : await runReader();

    if (
      out.source === 'deterministic' &&
      (out.fallbackReason === 'ai_off' ||
        out.fallbackReason === 'budget_exceeded' ||
        out.fallbackReason === 'empty')
    ) {
      ticket.refund?.();
    }

    const aiState: ProjectClientDeliveryBriefAiState =
      out.source === 'ai' ? 'used' : mapFallbackReasonToAiState(out.fallbackReason);

    return {
      partyId: source.partyId,
      locale,
      aiState,
      source: out.source,
      ...(out.fallbackReason ? { fallbackReason: out.fallbackReason } : {}),
      healthVerdict: out.healthVerdict,
      renewalReadiness: out.renewalReadiness,
      summary: out.summary,
      highlights: out.highlights,
      risks: out.risks,
      nextSteps: out.nextSteps,
      metrics: out.metrics,
      tainted: true,
      humanApprovalRequired: true,
    };
  } catch (error: unknown) {
    ticket.refund?.();
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof AiBudgetExhaustedError) {
      return fallback('budget', 'budget_exceeded');
    }
    console.error(
      '[project-client-delivery-brief-ai] clientDeliveryBrief failed',
      error instanceof Error ? error.name : typeof error,
    );
    return fallback('failed', 'unavailable');
  } finally {
    ticket.release();
  }
}
