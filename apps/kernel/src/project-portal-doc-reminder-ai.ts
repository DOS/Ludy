// SPDX-License-Identifier: AGPL-3.0-only
// Kernel AI orchestrator for Wave 32B Slice 3 (#10331):
// Metered @Vy Missing-Docs Reminder Drafter ('projects.portal_doc_reminder_draft').
//
// Strictly read-only, proposal-only, executed outside any DB transaction:
//   - Receives allowlisted source from projects.portal.doc_request.reminder_source.
//   - Short-circuits forbidden / empty / paused / budget / off / busy BEFORE spending model tokens.
//   - Wraps the metered call in withAiScope when a meter is provided (and respects ambient scope).
//   - Always returns tainted: true and humanApprovalRequired: true; zero DB writes and zero auto-send.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicProjectPortalDocReminder,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectPortalDocReminderDraftInput,
  type ProjectPortalDocReminderFallbackReason,
} from '@ludy/agent';
import type {
  ProjectPortalDocReminderAiState,
  ProjectPortalDocReminderLocale,
  ProjectPortalDocReminderTone,
  ProjectPortalDocRequestReminderDraftResult,
} from '@ludy/kernel-contract';
import type { ProjectPortalDocReminderSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectPortalDocReminderAi {
  reader: Partial<Pick<InboxReader, 'projectPortalDocReminderDraft'>> | null;
  budget: DraftBudget;
}

export function projectPortalDocReminderAi(
  reader: Partial<Pick<InboxReader, 'projectPortalDocReminderDraft'>> | null,
  budget: DraftBudget,
): ProjectPortalDocReminderAi {
  return { reader, budget };
}

export interface PreparePortalDocReminderDraftOptions {
  tone?: ProjectPortalDocReminderTone | undefined;
  locale?: ProjectPortalDocReminderLocale | undefined;
  meter?: AiMeter | null | undefined;
}

function mapFallbackReasonToAiState(
  reason: ProjectPortalDocReminderFallbackReason | undefined,
): ProjectPortalDocReminderAiState {
  if (reason === 'empty') return 'empty';
  if (reason === 'forbidden') return 'forbidden';
  if (reason === 'ai_off') return 'off';
  if (reason === 'paused') return 'paused';
  if (reason === 'budget_exceeded') return 'budget';
  if (reason === 'busy') return 'busy';
  if (reason === 'leak_refused') return 'refused';
  return 'failed';
}

export async function preparePortalDocReminderDraft(
  ai: ProjectPortalDocReminderAi,
  orgId: string,
  userId: string,
  source: ProjectPortalDocReminderSource,
  options: PreparePortalDocReminderDraftOptions = {},
): Promise<ProjectPortalDocRequestReminderDraftResult> {
  const tone: ProjectPortalDocReminderTone = options.tone ?? 'polite';
  const locale: ProjectPortalDocReminderLocale = options.locale ?? 'vi';

  if (source.aiAllowed === false) {
    return {
      projectId: source.projectId,
      portalLinkId: source.portalLinkId,
      portalLabel: null,
      locale,
      tone,
      aiState: 'forbidden',
      source: 'deterministic',
      fallbackReason: 'forbidden',
      zaloMessage: '',
      emailSubject: '',
      emailBody: '',
      missingCount: 0,
      overdueCount: 0,
      reuploadCount: 0,
      tainted: true,
      humanApprovalRequired: true,
    };
  }

  const input: ProjectPortalDocReminderDraftInput = {
    locale,
    tone,
    today: source.todayVn,
    projectName: source.projectName,
    portalLabel: source.portalLabel,
    missingCount: source.missingCount,
    overdueCount: source.overdueCount,
    reuploadCount: source.reuploadCount,
    items: source.items.map((item) => ({
      id: item.id,
      title: item.title,
      description: item.description,
      dueOn: item.dueOn,
      status: item.status,
      reuploadNote: item.reuploadNote,
      isOverdue: item.isOverdue,
    })),
  };

  const fallback = (
    aiState: ProjectPortalDocReminderAiState,
    fallbackReason: ProjectPortalDocReminderFallbackReason,
  ): ProjectPortalDocRequestReminderDraftResult => {
    const built = buildDeterministicProjectPortalDocReminder(input);
    return {
      projectId: source.projectId,
      portalLinkId: source.portalLinkId,
      portalLabel: source.portalLabel,
      locale,
      tone,
      aiState,
      source: 'deterministic',
      fallbackReason,
      zaloMessage: built.zaloMessage,
      emailSubject: built.emailSubject,
      emailBody: built.emailBody,
      missingCount: source.missingCount,
      overdueCount: source.overdueCount,
      reuploadCount: source.reuploadCount,
      tainted: true,
      humanApprovalRequired: true,
    };
  };

  if (source.items.length === 0 && source.missingCount === 0) {
    return fallback('empty', 'empty');
  }
  if (source.aiStopped) {
    return fallback('paused', 'paused');
  }
  if (source.aiBudgetSpent) {
    return fallback('budget', 'budget_exceeded');
  }
  if (!ai.reader?.projectPortalDocReminderDraft) {
    return fallback('off', 'ai_off');
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return fallback('busy', 'busy');
  }

  const runReader = () => ai.reader!.projectPortalDocReminderDraft!(input);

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

    const aiState: ProjectPortalDocReminderAiState =
      out.source === 'ai' ? 'used' : mapFallbackReasonToAiState(out.fallbackReason);

    return {
      projectId: source.projectId,
      portalLinkId: source.portalLinkId,
      portalLabel: source.portalLabel,
      locale,
      tone,
      aiState,
      source: out.source,
      ...(out.fallbackReason ? { fallbackReason: out.fallbackReason } : {}),
      zaloMessage: out.zaloMessage,
      emailSubject: out.emailSubject,
      emailBody: out.emailBody,
      missingCount: source.missingCount,
      overdueCount: source.overdueCount,
      reuploadCount: source.reuploadCount,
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
      '[project-portal-doc-reminder-ai] reminderDraft failed',
      error instanceof Error ? error.name : typeof error,
    );
    return fallback('failed', 'unavailable');
  } finally {
    ticket.release();
  }
}
