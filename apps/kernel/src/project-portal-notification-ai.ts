// SPDX-License-Identifier: AGPL-3.0-only
// Kernel AI orchestrator for Wave 36B Slice 3 (#11179):
// Metered @Vy Omnichannel Approval-Reminder & Portal-Update Drafter
// ('projects.portal_notification_draft').
//
// Strictly read-only, draft-only, executed outside any DB transaction:
//   - Receives allowlisted client-safe source from projects.portal.notification.vy_draft_source.
//   - ZNS Safety Rule: short-circuits channel === 'zns' FIRST with deterministic server-owned
//     notice, spending ZERO DraftBudget and ZERO AI meter tokens.
//   - Short-circuits forbidden / paused / budget / off / busy BEFORE spending model tokens.
//   - Wraps the metered call in withAiScope when an explicit meter is provided (else respects ambient scope).
//   - Always returns tainted: true and humanApprovalRequired: true; zero DB writes and zero auto-send.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicProjectPortalNotificationDraft,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectPortalNotificationAgentFallbackReason,
  type ProjectPortalNotificationDraftAgentInput,
} from '@ludy/agent';
import type {
  PortalNotificationVyAiState,
  PortalNotificationVyDraftResult,
  PortalNotificationVyFallbackReason,
  PortalNotificationVyGroundedFacts,
} from '@ludy/kernel-contract';
import type { PortalNotificationVyDraftSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectPortalNotificationAi {
  reader: Partial<Pick<InboxReader, 'projectPortalNotificationDraft'>> | null;
  budget: DraftBudget;
}

export function projectPortalNotificationAi(
  reader: Partial<Pick<InboxReader, 'projectPortalNotificationDraft'>> | null,
  budget: DraftBudget,
): ProjectPortalNotificationAi {
  return { reader, budget };
}

export interface PrepareProjectPortalNotificationDraftOptions {
  meter?: AiMeter | null | undefined;
}

function mapFallbackReasonToAiState(
  reason: ProjectPortalNotificationAgentFallbackReason | undefined,
): PortalNotificationVyAiState {
  if (reason === 'zns_server_owned') return 'zns_deterministic';
  if (reason === 'ai_off') return 'off';
  if (reason === 'budget_exceeded') return 'budget';
  if (reason === 'leak_refused') return 'refused';
  return 'failed';
}

function toGroundedFacts(
  source: PortalNotificationVyDraftSource,
): PortalNotificationVyGroundedFacts {
  let amountSummary: string | null = null;
  if (!source.moneyRedacted && source.currency) {
    if (source.targetKind === 'change_order' && source.amountDelta) {
      amountSummary = `${source.amountDelta} ${source.currency}`;
    } else if (source.targetKind === 'milestone_payment') {
      const amt = source.remainingAmount !== null ? source.remainingAmount : source.billedAmount;
      if (amt !== null) amountSummary = `${amt} ${source.currency}`;
    }
  }

  return {
    projectName: source.projectName,
    portalLabel: source.portalLabel,
    targetKind: source.targetKind,
    itemTitle: source.itemTitle,
    dueOn: source.dueOn ?? source.publishedOn,
    amountSummary,
    currency: source.moneyRedacted ? null : source.currency,
    scheduleDeltaDays: source.scheduleDeltaDays,
    pendingCount: source.pendingCount,
    moneyRedacted: source.moneyRedacted,
  };
}

function toAgentInput(
  source: PortalNotificationVyDraftSource,
): ProjectPortalNotificationDraftAgentInput {
  return {
    locale: source.locale,
    tone: source.tone,
    channel: source.channel,
    targetKind: source.targetKind,
    today: source.todayVn,
    projectName: source.projectName,
    portalLabel: source.portalLabel,
    itemTitle: source.itemTitle,
    itemCode: source.itemCode,
    dueOn: source.dueOn,
    publishedOn: source.publishedOn,
    statusTag: source.statusTag,
    reuploadNote: source.reuploadNote,
    currency: source.moneyRedacted ? null : source.currency,
    amountDelta: source.moneyRedacted ? null : source.amountDelta,
    billedAmount: source.moneyRedacted ? null : source.billedAmount,
    collectedAmount: source.moneyRedacted ? null : source.collectedAmount,
    remainingAmount: source.moneyRedacted ? null : source.remainingAmount,
    scheduleDeltaDays: source.scheduleDeltaDays,
    pendingCount: source.pendingCount,
    moneyRedacted: source.moneyRedacted,
    relatedItems: source.relatedItems,
  };
}

/**
 * Prepares a metered @Vy omnichannel client portal notification or approval-reminder draft.
 * Strictly read-only, draft-only, zero DB writes, zero outbound sends, zero ZNS AI generation.
 */
export async function prepareProjectPortalNotificationDraft(
  ai: ProjectPortalNotificationAi,
  orgId: string,
  userId: string,
  source: PortalNotificationVyDraftSource,
  options: PrepareProjectPortalNotificationDraftOptions = {},
): Promise<PortalNotificationVyDraftResult> {
  const groundedFacts = toGroundedFacts(source);
  const input = toAgentInput(source);

  const fallback = (
    aiState: PortalNotificationVyAiState,
    fallbackReason: PortalNotificationVyFallbackReason,
  ): PortalNotificationVyDraftResult => {
    const built = buildDeterministicProjectPortalNotificationDraft(input);
    return {
      projectId: source.projectId,
      portalLinkId: source.portalLinkId,
      targetKind: source.targetKind,
      targetId: source.targetId,
      channel: source.channel,
      tone: source.tone,
      locale: source.locale,
      source: 'deterministic',
      aiState,
      fallbackReason,
      subject: built.subject,
      bodyText: built.bodyText,
      groundedFacts,
      tainted: true,
      humanApprovalRequired: true,
    };
  };

  // ZNS Safety Rule: NEVER call AI or spend DraftBudget/AI meter budget for ZNS.
  if (source.channel === 'zns') {
    return fallback('zns_deterministic', 'zns_server_owned');
  }
  if (source.aiAllowed === false) {
    return fallback('forbidden', 'forbidden');
  }
  if (source.aiStopped) {
    return fallback('paused', 'paused');
  }
  if (source.aiBudgetSpent) {
    return fallback('budget', 'budget_exceeded');
  }
  if (!ai.reader?.projectPortalNotificationDraft) {
    return fallback('off', 'ai_off');
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return fallback('busy', 'busy');
  }

  const runReader = () => ai.reader!.projectPortalNotificationDraft!(input);

  try {
    const out = options.meter
      ? await withAiScope({ orgId, meter: options.meter }, runReader)
      : await runReader();

    if (
      out.source === 'deterministic' &&
      (out.fallbackReason === 'ai_off' ||
        out.fallbackReason === 'budget_exceeded' ||
        out.fallbackReason === 'zns_server_owned' ||
        out.fallbackReason === 'unavailable')
    ) {
      ticket.refund?.();
    }

    const aiState: PortalNotificationVyAiState =
      out.source === 'ai' ? 'ok' : mapFallbackReasonToAiState(out.fallbackReason);

    return {
      projectId: source.projectId,
      portalLinkId: source.portalLinkId,
      targetKind: source.targetKind,
      targetId: source.targetId,
      channel: source.channel,
      tone: source.tone,
      locale: source.locale,
      source: out.source,
      aiState,
      ...(out.fallbackReason ? { fallbackReason: out.fallbackReason } : {}),
      subject: out.subject,
      bodyText: out.bodyText,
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
      '[project-portal-notification-ai] vyDraft failed',
      error instanceof Error ? error.name : typeof error,
    );
    return fallback('failed', 'unavailable');
  } finally {
    ticket.release();
  }
}
