// SPDX-License-Identifier: AGPL-3.0-only
// Kernel AI orchestrator for Wave 35A Slice 3 (#10913):
// Metered @Vy Client Portal Payment-Nudge, CSAT Recovery & Testimonial Drafter
// ('projects.portal_cash_csat_draft').
//
// Strictly read-only, draft-only, executed outside any DB transaction:
//   - Receives allowlisted, client-safe source from projects.portal.cash_csat_vy_source.
//   - Strips bankAccountNumber / bankName / bankCode / transferMemo if financeEntitled === false.
//   - Short-circuits empty / paused / budget / off / busy BEFORE spending model tokens.
//   - Wraps the metered call in withAiScope when an explicit meter is provided (else respects ambient scope).
//   - Always returns tainted: true and humanApprovalRequired: true; zero DB writes and zero auto-send.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicProjectPortalCashCsatDraft,
  hasPortalCashCsatTargetPayload,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectPortalCashCsatAgentFallbackReason,
  type ProjectPortalCashCsatDraftAgentInput,
} from '@ludy/agent';
import type {
  ProjectPortalCashCsatAiState,
  ProjectPortalCashCsatFallbackReason,
  ProjectPortalCashCsatGroundedFacts,
  ProjectPortalCashCsatVyDraftResult,
} from '@ludy/kernel-contract';
import type { ProjectPortalCashCsatVySource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectPortalCashCsatAi {
  reader: Partial<Pick<InboxReader, 'projectPortalCashCsatDraft'>> | null;
  budget: DraftBudget;
}

export function projectPortalCashCsatAi(
  reader: Partial<Pick<InboxReader, 'projectPortalCashCsatDraft'>> | null,
  budget: DraftBudget,
): ProjectPortalCashCsatAi {
  return { reader, budget };
}

export interface PrepareProjectPortalCashCsatDraftOptions {
  meter?: AiMeter | null | undefined;
  financeEntitled?: boolean | undefined;
}

function mapFallbackReasonToAiState(
  reason: ProjectPortalCashCsatAgentFallbackReason | undefined,
): ProjectPortalCashCsatAiState {
  if (reason === 'empty') return 'empty';
  if (reason === 'ai_off') return 'off';
  if (reason === 'budget_exceeded') return 'budget';
  if (reason === 'leak_refused') return 'refused';
  return 'failed';
}

function applyFinanceEntitlement(
  source: ProjectPortalCashCsatVySource,
  financeEntitled: boolean | undefined,
): ProjectPortalCashCsatVySource {
  if (financeEntitled !== false || !source.payment) {
    return source;
  }
  return {
    ...source,
    payment: {
      ...source.payment,
      bankName: null,
      bankCode: null,
      bankAccountNumber: null,
      transferMemo: null,
    },
  };
}

function toGroundedFacts(
  source: ProjectPortalCashCsatVySource,
): ProjectPortalCashCsatGroundedFacts {
  return {
    projectName: source.projectName,
    payment: source.payment
      ? {
          milestoneId: source.payment.milestoneId,
          milestoneName: source.payment.milestoneName,
          invoiceRef: source.payment.invoiceRef,
          currency: source.payment.currency,
          billedAmount: source.payment.billedAmount,
          collectedAmount: source.payment.collectedAmount,
          remainingAmount: source.payment.remainingAmount,
          dueOn: source.payment.dueOn,
          bankName: source.payment.bankName,
          bankCode: source.payment.bankCode,
          bankAccountNumber: source.payment.bankAccountNumber,
          transferMemo: source.payment.transferMemo,
        }
      : null,
    csat: source.csat
      ? {
          ratingId: source.csat.ratingId,
          rating: source.csat.rating,
          targetKind: source.csat.targetKind,
          targetLabel: source.csat.targetLabel,
          authorName: source.csat.authorName,
          allowTestimonialUse: source.csat.allowTestimonialUse,
          openFeedbackCount: source.csat.openFeedbackCount,
          completedMilestoneCount: source.csat.completedMilestoneCount,
          approvedDeliverableCount: source.csat.approvedDeliverableCount,
        }
      : null,
  };
}

function toAgentInput(
  source: ProjectPortalCashCsatVySource,
): ProjectPortalCashCsatDraftAgentInput {
  return {
    locale: source.locale,
    today: source.todayVn,
    mode: source.mode,
    channel: source.channel,
    projectName: source.projectName,
    payment: source.payment
      ? {
          milestoneName: source.payment.milestoneName,
          invoiceRef: source.payment.invoiceRef,
          currency: source.payment.currency,
          billedAmount: source.payment.billedAmount,
          collectedAmount: source.payment.collectedAmount,
          remainingAmount: source.payment.remainingAmount,
          dueOn: source.payment.dueOn,
          bankName: source.payment.bankName,
          bankCode: source.payment.bankCode,
          bankAccountNumber: source.payment.bankAccountNumber,
          transferMemo: source.payment.transferMemo,
        }
      : null,
    csat: source.csat
      ? {
          rating: source.csat.rating,
          targetKind: source.csat.targetKind,
          targetLabel: source.csat.targetLabel,
          authorName: source.csat.authorName,
          note: source.csat.note,
          allowTestimonialUse: source.csat.allowTestimonialUse,
          recoveryStatus: source.csat.recoveryStatus,
          openFeedbackCount: source.csat.openFeedbackCount,
          completedMilestoneCount: source.csat.completedMilestoneCount,
          approvedDeliverableCount: source.csat.approvedDeliverableCount,
          deliverableTitles: source.csat.deliverableTitles,
        }
      : null,
  };
}

/**
 * Prepares a metered @Vy client-portal payment nudge, CSAT recovery reply, or testimonial ask.
 * Strictly read-only, copy-only, zero DB writes, zero outbound sends.
 */
export async function prepareProjectPortalCashCsatDraft(
  ai: ProjectPortalCashCsatAi,
  orgId: string,
  userId: string,
  rawSource: ProjectPortalCashCsatVySource,
  options: PrepareProjectPortalCashCsatDraftOptions = {},
): Promise<ProjectPortalCashCsatVyDraftResult> {
  const source = applyFinanceEntitlement(rawSource, options.financeEntitled);
  const groundedFacts = toGroundedFacts(source);
  const input = toAgentInput(source);

  const fallback = (
    aiState: ProjectPortalCashCsatAiState,
    fallbackReason: ProjectPortalCashCsatFallbackReason,
  ): ProjectPortalCashCsatVyDraftResult => {
    const built = buildDeterministicProjectPortalCashCsatDraft(input);
    return {
      projectId: source.projectId,
      mode: source.mode,
      channel: source.channel,
      locale: source.locale,
      source: 'deterministic',
      aiState,
      fallbackReason,
      subject: built.subject,
      messageBody: built.messageBody,
      internalChecklist: built.internalChecklist,
      groundedFacts,
      tainted: true,
      humanApprovalRequired: true,
    };
  };

  if (source.aiAllowed === false) {
    return fallback('off', 'ai_off');
  }
  if (!hasPortalCashCsatTargetPayload(input)) {
    return fallback('empty', 'empty');
  }
  if (source.aiStopped) {
    return fallback('paused', 'paused');
  }
  if (source.aiBudgetSpent) {
    return fallback('budget', 'budget_exceeded');
  }
  if (!ai.reader?.projectPortalCashCsatDraft) {
    return fallback('off', 'ai_off');
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return fallback('busy', 'busy');
  }

  const runReader = () => ai.reader!.projectPortalCashCsatDraft!(input);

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

    const aiState: ProjectPortalCashCsatAiState =
      out.source === 'ai' ? 'ok' : mapFallbackReasonToAiState(out.fallbackReason);

    return {
      projectId: source.projectId,
      mode: source.mode,
      channel: source.channel,
      locale: source.locale,
      source: out.source,
      aiState,
      ...(out.fallbackReason ? { fallbackReason: out.fallbackReason } : {}),
      subject: out.subject,
      messageBody: out.messageBody,
      internalChecklist: out.internalChecklist,
      groundedFacts,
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
      '[project-portal-cash-csat-ai] vyCashCsatDraft failed',
      error instanceof Error ? error.name : typeof error,
    );
    return fallback('failed', 'unavailable');
  } finally {
    ticket.release();
  }
}
