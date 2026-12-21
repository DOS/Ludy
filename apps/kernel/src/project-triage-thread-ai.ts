// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestrator for Wave 35B Slice 3 (#10908):
// Metered @Vy Thread-to-Task Extractor & Client Resolution Reply Drafter.
// Runs strictly OUTSIDE any DB transaction on top of RLS-checked read-only sources
// (`projects.triage.thread_extract_source` and `projects.triage.resolution_draft_source`),
// enforces viewer/write permission, conversation auto-draft setting, kill-switch, monthly AI budget,
// and per-user DraftBudget concurrency limits, with 100% deterministic fallback.
// Zero DB writes and zero outbound message sends; always tainted: true and humanApprovalRequired: true.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicClientResolutionReply,
  buildDeterministicThreadExtract,
  type ProjectTriageResolutionDraftAgentInput,
  type ProjectTriageThreadAiPort,
  type ProjectTriageThreadExtractAgentInput,
} from '@ludy/agent';
import type {
  ProjectTriageDraftResolutionReplyResult,
  ProjectTriageExtractFromThreadResult,
  ProjectTriageIntakeAiState,
} from '@ludy/kernel-contract';
import type {
  ProjectTriageResolutionDraftSource,
  ProjectTriageThreadExtractSource,
} from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectTriageThreadAi {
  port: Partial<ProjectTriageThreadAiPort> | null;
  budget: DraftBudget;
}

export function projectTriageThreadAi(
  port: ProjectTriageThreadAi['port'],
  budget: DraftBudget,
): ProjectTriageThreadAi {
  return { port, budget };
}

function buildExtractResult(
  source: ProjectTriageThreadExtractSource,
  payload: {
    aiState: ProjectTriageIntakeAiState;
    usedAi: boolean;
    title: string;
    description: string;
    priority: ProjectTriageExtractFromThreadResult['priority'];
    suggestedProjectId: string | null;
    suggestedProjectName: string | null;
    suggestedAssigneePositionId: string | null;
    suggestedAssigneeLabel: string | null;
    suggestedSlaHours: number | null;
    confidenceNote: string;
  },
): ProjectTriageExtractFromThreadResult {
  return {
    conversationId: source.conversationId,
    sourceChannel: source.sourceChannel,
    aiState: payload.aiState,
    usedAi: payload.usedAi,
    tainted: true,
    title: payload.title,
    description: payload.description,
    priority: payload.priority,
    suggestedProjectId: payload.suggestedProjectId,
    suggestedProjectName: payload.suggestedProjectName,
    suggestedAssigneePositionId: payload.suggestedAssigneePositionId,
    suggestedAssigneeLabel: payload.suggestedAssigneeLabel,
    suggestedSlaHours: payload.suggestedSlaHours,
    confidenceNote: payload.confidenceNote,
    humanApprovalRequired: true,
  };
}

function buildResolutionResult(
  source: ProjectTriageResolutionDraftSource,
  locale: 'vi' | 'en',
  tone: 'polite' | 'concise',
  payload: {
    aiState: ProjectTriageIntakeAiState;
    usedAi: boolean;
    subject: string | null;
    body: string;
    truncated: boolean;
  },
): ProjectTriageDraftResolutionReplyResult {
  return {
    triageItemId: source.triageItemId,
    projectId: source.projectId,
    projectName: source.projectName,
    conversationId: source.conversationId,
    conversationKind: source.conversationKind,
    channel: source.sourceChannel,
    channelProvider: source.channelProvider,
    replyAllowed: source.replyAllowed,
    replyMaxLength: source.replyMaxLength,
    locale,
    tone,
    aiState: payload.aiState,
    usedAi: payload.usedAi,
    tainted: true,
    subject: payload.subject,
    body: payload.body,
    truncated: payload.truncated,
    humanApprovalRequired: true,
  };
}

export async function prepareProjectTriageExtractFromThread(
  ai: ProjectTriageThreadAi,
  orgId: string,
  userId: string,
  source: ProjectTriageThreadExtractSource,
  options?: {
    language?: 'vi' | 'en' | undefined;
    conversationAutoDraft?: boolean | undefined;
  },
): Promise<ProjectTriageExtractFromThreadResult> {
  const language = options?.language ?? 'vi';
  const agentInput: ProjectTriageThreadExtractAgentInput = {
    language,
    conversationId: source.conversationId,
    sourceChannel: source.sourceChannel,
    channelProvider: source.channelProvider,
    senderUnverified: source.senderUnverified,
    subject: source.subject,
    contactLabel: source.contactLabel,
    messages: source.messages,
    projects: source.projects,
    assignees: source.assignees,
  };
  const deterministic = buildDeterministicThreadExtract(agentInput);
  const fallback = (aiState: ProjectTriageIntakeAiState): ProjectTriageExtractFromThreadResult =>
    buildExtractResult(source, {
      ...deterministic,
      aiState,
      usedAi: false,
    });

  if (!source.aiAllowed) return fallback('forbidden');
  if (!ai.port?.extractFromThread) return fallback('off');
  if (options?.conversationAutoDraft === false) return fallback('off');
  if (source.aiStopped) return fallback('paused');
  if (source.aiBudgetSpent) return fallback('budget');

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return fallback('busy');

  try {
    const out = await ai.port.extractFromThread(agentInput);
    if (out.aiState === 'budget' || out.aiState === 'off' || out.aiState === 'unavailable') {
      ticket.refund?.();
    }
    return buildExtractResult(source, {
      aiState: out.aiState,
      usedAi: out.usedAi,
      title: out.title,
      description: out.description,
      priority: out.priority,
      suggestedProjectId: out.suggestedProjectId,
      suggestedProjectName: out.suggestedProjectName,
      suggestedAssigneePositionId: out.suggestedAssigneePositionId,
      suggestedAssigneeLabel: out.suggestedAssigneeLabel,
      suggestedSlaHours: out.suggestedSlaHours,
      confidenceNote: out.confidenceNote,
    });
  } catch (error: unknown) {
    if (error instanceof AiMeterMissingError) {
      ticket.refund?.();
      throw error;
    }
    if (error instanceof AiBudgetExhaustedError) {
      ticket.refund?.();
      return fallback('budget');
    }
    ticket.refund?.();
    console.error(
      '[project-triage-thread-ai] extractFromThread failed',
      error instanceof Error ? error.name : typeof error,
    );
    return fallback('unavailable');
  } finally {
    ticket.release();
  }
}

export async function prepareProjectTriageDraftResolutionReply(
  ai: ProjectTriageThreadAi,
  orgId: string,
  userId: string,
  source: ProjectTriageResolutionDraftSource,
  options?: {
    locale?: 'vi' | 'en' | undefined;
    tone?: 'polite' | 'concise' | undefined;
    conversationAutoDraft?: boolean | undefined;
  },
): Promise<ProjectTriageDraftResolutionReplyResult> {
  const locale = options?.locale ?? 'vi';
  const tone = options?.tone ?? 'polite';
  const agentInput: ProjectTriageResolutionDraftAgentInput = {
    locale,
    tone,
    triageItemId: source.triageItemId,
    projectId: source.projectId,
    projectName: source.projectName,
    conversationId: source.conversationId,
    conversationKind: source.conversationKind,
    channel: source.sourceChannel,
    channelProvider: source.channelProvider,
    replyAllowed: source.replyAllowed,
    replyMaxLength: source.replyMaxLength,
    senderUnverified: source.senderUnverified,
    conversationSubject: source.conversationSubject,
    contactLabel: source.contactLabel,
    triageTitle: source.triageTitle,
    task: source.task,
    completionNotes: source.completionNotes,
    recentMessages: source.recentMessages,
  };
  const deterministic = buildDeterministicClientResolutionReply(agentInput);
  const fallback = (aiState: ProjectTriageIntakeAiState): ProjectTriageDraftResolutionReplyResult =>
    buildResolutionResult(source, locale, tone, {
      ...deterministic,
      aiState,
      usedAi: false,
    });

  if (!source.aiAllowed) return fallback('forbidden');
  if (!ai.port?.draftResolutionReply) return fallback('off');
  if (options?.conversationAutoDraft === false) return fallback('off');
  if (source.aiStopped) return fallback('paused');
  if (source.aiBudgetSpent) return fallback('budget');

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return fallback('busy');

  try {
    const out = await ai.port.draftResolutionReply(agentInput);
    if (out.aiState === 'budget' || out.aiState === 'off' || out.aiState === 'unavailable') {
      ticket.refund?.();
    }
    return buildResolutionResult(source, locale, tone, {
      aiState: out.aiState,
      usedAi: out.usedAi,
      subject: out.subject,
      body: out.body,
      truncated: out.truncated,
    });
  } catch (error: unknown) {
    if (error instanceof AiMeterMissingError) {
      ticket.refund?.();
      throw error;
    }
    if (error instanceof AiBudgetExhaustedError) {
      ticket.refund?.();
      return fallback('budget');
    }
    ticket.refund?.();
    console.error(
      '[project-triage-thread-ai] draftResolutionReply failed',
      error instanceof Error ? error.name : typeof error,
    );
    return fallback('unavailable');
  } finally {
    ticket.release();
  }
}
