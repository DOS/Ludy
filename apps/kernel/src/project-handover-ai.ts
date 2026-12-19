// SPDX-License-Identifier: AGPL-3.0-only
// Kernel AI orchestrator for Wave 31C Slice 3 (#10195):
// Metered @Vy Client Handover & Retrospective Drafter.
// Strictly read-only, draft-only, outside any DB transaction:
//   1) prepareHandoverClientSummaryDraft (projects.handover_client_summary):
//      builds strictly client-safe input (no internalMargin, expenses, retro, or private notes).
//   2) prepareHandoverRetrospectiveDraft (projects.handover_retro_draft):
//      builds internal delivery metrics + manager-gated internalMargin (never private notes per ADR-0037).
// Enforces viewer denial (aiState: 'forbidden', zero AI spend), kill switch ('paused'),
// budget exhaustion ('budget'), per-user DraftBudget ('busy'), and 100% deterministic fallback.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicClientHandoverNarrative,
  buildDeterministicInternalRetrospective,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectClientHandoverInput,
  type ProjectHandoverDraftFallbackReason,
  type ProjectInternalRetroInput,
} from '@ludy/agent';
import type {
  ProjectHandoverPackVyDraftClientSummaryResult,
  ProjectHandoverPackVyDraftRetrospectiveResult,
  ProjectHandoverVyAiState,
} from '@ludy/kernel-contract';
import type {
  ProjectHandoverVyClientSummarySource,
  ProjectHandoverVyRetrospectiveSource,
} from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectHandoverAi {
  reader: Partial<Pick<InboxReader, 'projectHandoverClientSummary' | 'projectHandoverRetroDraft'>> | null;
  budget: DraftBudget;
}

export function projectHandoverAi(
  reader: Partial<Pick<InboxReader, 'projectHandoverClientSummary' | 'projectHandoverRetroDraft'>> | null,
  budget: DraftBudget,
): ProjectHandoverAi {
  return { reader, budget };
}

export interface PrepareHandoverDraftOptions {
  meter?: AiMeter | null | undefined;
}

function mapFallbackReasonToAiState(reason: ProjectHandoverDraftFallbackReason | undefined): ProjectHandoverVyAiState {
  if (reason === 'leak_refused') return 'leak_refused';
  if (reason === 'budget_exceeded') return 'budget';
  if (reason === 'ai_off') return 'off';
  return 'failed';
}

/**
 * Prepares a client-safe handover narrative draft via Vy (projects.handover_client_summary).
 * Zero DB mutations; human explicitly applies via projects.handover_pack.update and approves separately.
 */
export async function prepareHandoverClientSummaryDraft(
  ai: ProjectHandoverAi,
  orgId: string,
  userId: string,
  source: ProjectHandoverVyClientSummarySource,
  locale: 'vi' | 'en' = 'vi',
  options: PrepareHandoverDraftOptions = {},
): Promise<ProjectHandoverPackVyDraftClientSummaryResult> {
  // Strictly client-safe projection: never carries internalMargin, budget caps, expenses, retro, or private notes.
  const input: ProjectClientHandoverInput = {
    locale,
    today: source.todayVn,
    projectName: source.projectName,
    packKind: source.packKind,
    milestones: source.milestones.map((m) => ({
      name: m.name,
      status: m.status,
      targetDate: m.targetDate,
      completedAt: m.completedAt,
      progressPct: m.progressPct,
    })),
    deliverables: source.deliverables.map((d) => ({
      title: d.title,
      status: d.status,
      milestoneName: d.milestoneName,
      completedAt: d.completedAt,
    })),
    hoursLogged: source.hoursLogged,
    billableHours: source.billableHours,
    billedTotal: source.billedTotal,
    currency: source.currency,
    existingClientSummaryMd: source.existingClientSummaryMd,
  };

  const fallback = (
    aiState: ProjectHandoverVyAiState,
    fallbackReason: ProjectHandoverDraftFallbackReason,
  ): ProjectHandoverPackVyDraftClientSummaryResult => {
    const det = buildDeterministicClientHandoverNarrative(input);
    return {
      projectId: source.projectId,
      packId: source.packId,
      locale,
      clientSummaryMd: det.clientSummaryMd,
      highlights: det.highlights,
      source: 'deterministic',
      aiState,
      fallbackReason,
      tainted: true,
      humanApprovalRequired: true,
    };
  };

  if (source.aiAllowed === false) {
    return fallback('forbidden', 'ai_off');
  }
  if (source.aiStopped) {
    return fallback('paused', 'ai_off');
  }
  if (source.aiBudgetSpent) {
    return fallback('budget', 'budget_exceeded');
  }
  if (!ai.reader?.projectHandoverClientSummary) {
    return fallback('off', 'ai_off');
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return fallback('busy', 'unavailable');
  }

  const runReader = () => ai.reader!.projectHandoverClientSummary!(input);

  try {
    const out = options.meter
      ? await withAiScope({ orgId, meter: options.meter }, runReader)
      : await runReader();
    if (
      out.source === 'deterministic' &&
      (out.fallbackReason === 'ai_off' || out.fallbackReason === 'budget_exceeded')
    ) {
      ticket.refund?.();
    }
    const aiState: ProjectHandoverVyAiState =
      out.source === 'ai' ? 'used' : mapFallbackReasonToAiState(out.fallbackReason);
    return {
      projectId: source.projectId,
      packId: source.packId,
      locale,
      clientSummaryMd: out.clientSummaryMd,
      highlights: out.highlights,
      source: out.source,
      aiState,
      ...(out.fallbackReason ? { fallbackReason: out.fallbackReason } : {}),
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
    console.error('[project-handover-ai] clientSummary failed', error instanceof Error ? error.name : typeof error);
    return fallback('failed', 'unavailable');
  } finally {
    ticket.release();
  }
}

/**
 * Prepares an internal retrospective draft via Vy (projects.handover_retro_draft).
 * Strictly gates internalMargin to manager callers and excludes all private notes (ADR-0037).
 * Zero DB mutations; human explicitly applies via projects.handover_pack.update.
 */
export async function prepareHandoverRetrospectiveDraft(
  ai: ProjectHandoverAi,
  orgId: string,
  userId: string,
  source: ProjectHandoverVyRetrospectiveSource,
  locale: 'vi' | 'en' = 'vi',
  options: PrepareHandoverDraftOptions = {},
): Promise<ProjectHandoverPackVyDraftRetrospectiveResult> {
  const input: ProjectInternalRetroInput = {
    locale,
    today: source.todayVn,
    projectName: source.projectName,
    packKind: source.packKind,
    callerIsManager: source.callerIsManager,
    deliveryMetrics: { ...source.deliveryMetrics },
    milestones: source.milestones.map((m) => ({
      name: m.name,
      status: m.status,
      targetDate: m.targetDate,
      completedAt: m.completedAt,
      totalTasks: m.totalTasks,
      completedTasks: m.completedTasks,
      overdueTasks: m.overdueTasks,
      varianceDays: m.varianceDays,
    })),
    internalMargin: source.callerIsManager ? source.internalMargin : null,
    existingRetroWentWell: source.existingRetroWentWell,
    existingRetroImprove: source.existingRetroImprove,
  };

  const fallback = (
    aiState: ProjectHandoverVyAiState,
    fallbackReason: ProjectHandoverDraftFallbackReason,
  ): ProjectHandoverPackVyDraftRetrospectiveResult => {
    const det = buildDeterministicInternalRetrospective(input);
    return {
      projectId: source.projectId,
      packId: source.packId,
      locale,
      retroWentWell: det.retroWentWell,
      retroImprove: det.retroImprove,
      retroActionItems: det.retroActionItems.map((item) => ({
        title: item.title,
        owner: item.owner ?? null,
        dueDate: item.dueDate ?? null,
        createSop: item.createSop,
      })),
      includedInternalMargin: det.includedInternalMargin,
      source: 'deterministic',
      aiState,
      fallbackReason,
      tainted: true,
      humanApprovalRequired: true,
    };
  };

  if (source.aiAllowed === false) {
    return fallback('forbidden', 'ai_off');
  }
  if (source.aiStopped) {
    return fallback('paused', 'ai_off');
  }
  if (source.aiBudgetSpent) {
    return fallback('budget', 'budget_exceeded');
  }
  if (!ai.reader?.projectHandoverRetroDraft) {
    return fallback('off', 'ai_off');
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return fallback('busy', 'unavailable');
  }

  const runReader = () => ai.reader!.projectHandoverRetroDraft!(input);

  try {
    const out = options.meter
      ? await withAiScope({ orgId, meter: options.meter }, runReader)
      : await runReader();
    if (
      out.source === 'deterministic' &&
      (out.fallbackReason === 'ai_off' || out.fallbackReason === 'budget_exceeded')
    ) {
      ticket.refund?.();
    }
    const aiState: ProjectHandoverVyAiState =
      out.source === 'ai' ? 'used' : mapFallbackReasonToAiState(out.fallbackReason);
    return {
      projectId: source.projectId,
      packId: source.packId,
      locale,
      retroWentWell: out.retroWentWell,
      retroImprove: out.retroImprove,
      retroActionItems: out.retroActionItems.map((item) => ({
        title: item.title,
        owner: item.owner ?? null,
        dueDate: item.dueDate ?? null,
        createSop: item.createSop,
      })),
      includedInternalMargin: out.includedInternalMargin,
      source: out.source,
      aiState,
      ...(out.fallbackReason ? { fallbackReason: out.fallbackReason } : {}),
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
    console.error('[project-handover-ai] retrospective failed', error instanceof Error ? error.name : typeof error);
    return fallback('failed', 'unavailable');
  } finally {
    ticket.release();
  }
}
