// SPDX-License-Identifier: AGPL-3.0-only
// Kernel AI orchestrator for Wave 34A Slice 3 (#10710):
// Metered @Vy Legal-Clause Polisher, Handover Terms Polisher & Unsigned-Document Follow-Up Drafter
// ('projects.esign_handoff_draft').
//
// Strictly read-only, draft-only, executed outside any DB transaction:
//   - Receives allowlisted, client-safe source from projects.esign_handoff.vy_draft_source.
//   - Short-circuits empty / forbidden / paused / budget / off / busy BEFORE spending model tokens.
//   - Wraps the metered call in withAiScope when an explicit meter is provided (else respects ambient scope).
//   - Always returns tainted: true and humanApprovalRequired: true; zero DB writes and zero auto-send.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicProjectEsignHandoffDraft,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectEsignHandoffAgentFallbackReason,
  type ProjectEsignHandoffDraftAgentInput,
} from '@ludy/agent';
import type {
  ProjectEsignHandoffAiState,
  ProjectEsignHandoffFallbackReason,
  ProjectEsignHandoffFollowupStats,
  ProjectEsignHandoffVyDraftResult,
} from '@ludy/kernel-contract';
import type { ProjectEsignHandoffVyDraftSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectEsignHandoffAi {
  reader: Partial<Pick<InboxReader, 'projectEsignHandoffDraft'>> | null;
  budget: DraftBudget;
}

export function projectEsignHandoffAi(
  reader: Partial<Pick<InboxReader, 'projectEsignHandoffDraft'>> | null,
  budget: DraftBudget,
): ProjectEsignHandoffAi {
  return { reader, budget };
}

export interface PrepareProjectEsignHandoffDraftOptions {
  meter?: AiMeter | null | undefined;
}

function mapFallbackReasonToAiState(
  reason: ProjectEsignHandoffAgentFallbackReason | undefined,
): ProjectEsignHandoffAiState {
  if (reason === 'empty') return 'empty';
  if (reason === 'ai_off') return 'off';
  if (reason === 'budget_exceeded') return 'budget';
  if (reason === 'leak_refused') return 'refused';
  return 'failed';
}

function toFollowupStats(
  source: ProjectEsignHandoffVyDraftSource,
): ProjectEsignHandoffFollowupStats | null {
  if (!source.followup) return null;
  return {
    envelopeStatus: source.followup.envelopeStatus,
    daysWaiting: source.followup.daysWaiting,
    pendingSignerCount: source.followup.pendingSignerCount,
    signedCount: source.followup.signedCount,
    totalSigners: source.followup.totalSigners,
    expiresOn: source.followup.expiresOn,
  };
}

function hasTargetPayload(source: ProjectEsignHandoffVyDraftSource): boolean {
  if (source.mode === 'addendum_clauses') return source.addendum !== null;
  if (source.mode === 'handover_clauses') return source.handover !== null;
  return source.followup !== null;
}

function toAgentInput(source: ProjectEsignHandoffVyDraftSource): ProjectEsignHandoffDraftAgentInput {
  return {
    locale: source.locale,
    today: source.todayVn,
    mode: source.mode,
    projectName: source.projectName,
    existingNotes: source.existingNotes,
    addendum: source.addendum
      ? {
          code: source.addendum.code,
          title: source.addendum.title,
          description: source.addendum.description,
          amountDelta: source.addendum.amountDelta,
          currency: source.addendum.currency,
          hoursDeltaMinutes: source.addendum.hoursDeltaMinutes,
          scheduleDeltaDays: source.addendum.scheduleDeltaDays,
          status: source.addendum.status,
        }
      : null,
    handover: source.handover
      ? {
          kind: source.handover.kind,
          billingMode: source.handover.billingMode,
          startOn: source.handover.startOn,
          targetOn: source.handover.targetOn,
          totalLoggedHours: source.handover.totalLoggedHours,
          billableHours: source.handover.billableHours,
          budgetHours: source.handover.budgetHours,
          totalMilestones: source.handover.totalMilestones,
          completedMilestones: source.handover.completedMilestones,
          totalDeliverables: source.handover.totalDeliverables,
          approvedDeliverables: source.handover.approvedDeliverables,
          milestones: source.handover.milestones.map((m) => ({
            name: m.name,
            status: m.status,
            dueOn: m.dueOn,
            acceptedAt: m.acceptedAt,
            acceptanceCertificateCode: m.acceptanceCertificateCode,
          })),
          deliverables: source.handover.deliverables.map((d) => ({
            title: d.title,
            taskStatus: d.taskStatus,
            latestVerdict: d.latestVerdict,
          })),
          clientSummaryMd: source.handover.clientSummaryMd,
        }
      : null,
    followup: source.followup
      ? {
          documentKind: source.followup.documentKind,
          documentCode: source.followup.documentCode,
          documentTitle: source.followup.documentTitle,
          envelopeStatus: source.followup.envelopeStatus,
          daysWaiting: source.followup.daysWaiting,
          pendingSignerCount: source.followup.pendingSignerCount,
          signedCount: source.followup.signedCount,
          totalSigners: source.followup.totalSigners,
          expiresOn: source.followup.expiresOn,
        }
      : null,
  };
}

/**
 * Prepares a metered @Vy eSign handoff draft (addendum clauses, handover terms, or unsigned follow-up).
 * Strictly read-only, draft-only, zero DB writes, zero outbound sends.
 */
export async function prepareProjectEsignHandoffDraft(
  ai: ProjectEsignHandoffAi,
  orgId: string,
  userId: string,
  source: ProjectEsignHandoffVyDraftSource,
  options: PrepareProjectEsignHandoffDraftOptions = {},
): Promise<ProjectEsignHandoffVyDraftResult> {
  const followupStats = toFollowupStats(source);
  const input = toAgentInput(source);

  const fallback = (
    aiState: ProjectEsignHandoffAiState,
    fallbackReason: ProjectEsignHandoffFallbackReason,
  ): ProjectEsignHandoffVyDraftResult => {
    const built = buildDeterministicProjectEsignHandoffDraft(input);
    return {
      projectId: source.projectId,
      mode: source.mode,
      locale: source.locale,
      clauses: built.clauses,
      summary: built.summary,
      subject: built.subject,
      body: built.body,
      followupStats,
      source: 'deterministic',
      aiState,
      fallbackReason,
      tainted: true,
      humanApprovalRequired: true,
    };
  };

  if (source.aiAllowed === false) {
    return {
      projectId: source.projectId,
      mode: source.mode,
      locale: source.locale,
      clauses: [],
      summary: null,
      subject: null,
      body: null,
      followupStats: null,
      source: 'deterministic',
      aiState: 'forbidden',
      fallbackReason: 'forbidden',
      tainted: true,
      humanApprovalRequired: true,
    };
  }
  if (!hasTargetPayload(source)) {
    return fallback('empty', 'empty');
  }
  if (source.aiStopped) {
    return fallback('paused', 'paused');
  }
  if (source.aiBudgetSpent) {
    return fallback('budget', 'budget_exceeded');
  }
  if (!ai.reader?.projectEsignHandoffDraft) {
    return fallback('off', 'ai_off');
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return fallback('busy', 'busy');
  }

  const runReader = () => ai.reader!.projectEsignHandoffDraft!(input);

  try {
    const out = options.meter
      ? await withAiScope({ orgId, meter: options.meter }, runReader)
      : await runReader();

    if (
      out.source === 'deterministic' &&
      (out.fallbackReason === 'ai_off' ||
        out.fallbackReason === 'budget_exceeded' ||
        out.fallbackReason === 'unavailable')
    ) {
      ticket.refund?.();
    }

    const aiState: ProjectEsignHandoffAiState =
      out.source === 'ai' ? 'used' : mapFallbackReasonToAiState(out.fallbackReason);

    return {
      projectId: source.projectId,
      mode: source.mode,
      locale: source.locale,
      clauses: out.clauses,
      summary: out.summary,
      subject: out.subject,
      body: out.body,
      followupStats,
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
    console.error(
      '[project-esign-handoff-ai] vyDraft failed',
      error instanceof Error ? error.name : typeof error,
    );
    return fallback('failed', 'unavailable');
  } finally {
    ticket.release();
  }
}
