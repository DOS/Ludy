// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestrator for @Vy Project Intake Triage Assist & Polite Vietnamese Acknowledgment Reply Draft (Wave 17F Slice 3a, Refs #8342).
// Consumes caller-scoped deterministic inputs from `projects.triage.vy_inputs`, enforces viewer role, kill-switch, monthly AI budget,
// and per-user DraftBudget concurrency limits strictly outside any DB transaction, and always falls back to 100% deterministic output.
// Zero auto-mutation and zero auto-sending; returns counts-only PII-free metadata.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicIntakeReplyDraft,
  buildDeterministicTriageAssist,
  type InboxReader,
  type ProjectIntakeReplyDraftAgentInput,
  type ProjectTriageIntakeAssistAgentInput,
} from '@ludy/agent';
import type {
  ProjectIntakeReplyDraftResult,
  ProjectTriageIntakeAiState,
  ProjectTriageIntakeAssistResult,
  ProjectTriageIntakeCategory,
} from '@ludy/kernel-contract';
import type { ProjectTriageVyInputsSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectTriageIntakeAi {
  reader: Partial<Pick<InboxReader, 'projectTriageIntakeAssist' | 'projectIntakeReplyDraft'>> | null;
  budget: DraftBudget;
}

export function projectTriageIntakeAi(
  reader: ProjectTriageIntakeAi['reader'],
  budget: DraftBudget,
): ProjectTriageIntakeAi {
  return { reader, budget };
}

function buildAssistResult(
  source: ProjectTriageVyInputsSource,
  payload: {
    aiState: ProjectTriageIntakeAiState;
    usedAi: boolean;
    tainted: boolean;
    suggestedCategory: ProjectTriageIntakeAssistResult['suggestedCategory'];
    suggestedPriority: ProjectTriageIntakeAssistResult['suggestedPriority'];
    suggestedMilestoneId: string | null;
    suggestedMilestoneName: string | null;
    duplicateCandidates: ProjectTriageIntakeAssistResult['duplicateCandidates'];
    rationale: string;
  },
): ProjectTriageIntakeAssistResult {
  return {
    itemId: source.item.id,
    projectId: source.item.projectId,
    projectName: source.item.projectName,
    aiState: payload.aiState,
    usedAi: payload.usedAi,
    tainted: payload.tainted,
    suggestedCategory: payload.suggestedCategory,
    suggestedPriority: payload.suggestedPriority,
    suggestedMilestoneId: payload.suggestedMilestoneId,
    suggestedMilestoneName: payload.suggestedMilestoneName,
    duplicateCandidates: payload.duplicateCandidates,
    rationale: payload.rationale,
    runMeta: {
      taskCandidateCount: source.tasks.length,
      milestoneCandidateCount: source.milestones.length,
      usedAi: payload.usedAi,
    },
  };
}

function buildReplyResult(
  source: ProjectTriageVyInputsSource,
  language: 'vi' | 'en',
  payload: {
    aiState: ProjectTriageIntakeAiState;
    usedAi: boolean;
    tainted: boolean;
    subject: string;
    body: string;
  },
): ProjectIntakeReplyDraftResult {
  return {
    itemId: source.item.id,
    projectId: source.item.projectId,
    projectName: source.item.projectName,
    language,
    aiState: payload.aiState,
    usedAi: payload.usedAi,
    tainted: payload.tainted,
    subject: payload.subject,
    body: payload.body,
    humanApprovalRequired: true,
    runMeta: {
      taskCandidateCount: source.tasks.length,
      milestoneCandidateCount: source.milestones.length,
      usedAi: payload.usedAi,
    },
  };
}

export async function prepareProjectTriageIntakeAssist(
  ai: ProjectTriageIntakeAi,
  orgId: string,
  userId: string,
  source: ProjectTriageVyInputsSource,
  language: 'vi' | 'en' = 'vi',
  options?: { conversationAutoDraft?: boolean },
): Promise<ProjectTriageIntakeAssistResult> {
  const agentInput: ProjectTriageIntakeAssistAgentInput = {
    language,
    item: source.item,
    tasks: source.tasks,
    milestones: source.milestones,
  };
  const deterministic = buildDeterministicTriageAssist(agentInput);
  const fallback = (aiState: ProjectTriageIntakeAiState): ProjectTriageIntakeAssistResult =>
    buildAssistResult(source, {
      ...deterministic,
      aiState,
      usedAi: false,
      tainted: false,
    });

  if (!source.aiAllowed) return fallback('forbidden');
  if (!ai.reader?.projectTriageIntakeAssist) return fallback('off');
  if (source.item.sourceType === 'kernel.conversation' && options?.conversationAutoDraft === false) {
    return fallback('off');
  }
  if (source.aiStopped) return fallback('paused');
  if (source.aiBudgetSpent) return fallback('budget');

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return fallback('busy');

  try {
    const out = await ai.reader.projectTriageIntakeAssist(agentInput);
    if (out.aiState === 'budget' || out.aiState === 'off') ticket.refund?.();
    return buildAssistResult(source, {
      aiState: out.aiState,
      usedAi: out.usedAi,
      tainted: out.tainted,
      suggestedCategory: out.suggestedCategory,
      suggestedPriority: out.suggestedPriority,
      suggestedMilestoneId: out.suggestedMilestoneId,
      suggestedMilestoneName: out.suggestedMilestoneName,
      duplicateCandidates: out.duplicateCandidates,
      rationale: out.rationale,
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
    console.error('[project-triage-intake-ai] triage assist failed', error instanceof Error ? error.name : typeof error);
    return fallback('unavailable');
  } finally {
    ticket.release();
  }
}

export async function prepareProjectIntakeReplyDraft(
  ai: ProjectTriageIntakeAi,
  orgId: string,
  userId: string,
  source: ProjectTriageVyInputsSource,
  options?: {
    language?: 'vi' | 'en' | undefined;
    suggestedCategory?: ProjectTriageIntakeCategory | null | undefined;
    tone?: 'polite' | 'concise' | undefined;
    conversationAutoDraft?: boolean | undefined;
  },
): Promise<ProjectIntakeReplyDraftResult> {
  const language = options?.language ?? 'vi';
  const agentInput: ProjectIntakeReplyDraftAgentInput = {
    language,
    item: source.item,
    taskCandidateCount: source.tasks.length,
    milestoneCandidateCount: source.milestones.length,
    suggestedCategory: options?.suggestedCategory ?? null,
    tone: options?.tone ?? 'polite',
  };
  const deterministic = buildDeterministicIntakeReplyDraft(agentInput);
  const fallback = (aiState: ProjectTriageIntakeAiState): ProjectIntakeReplyDraftResult =>
    buildReplyResult(source, language, {
      ...deterministic,
      aiState,
      usedAi: false,
      tainted: false,
    });

  if (!source.aiAllowed) return fallback('forbidden');
  if (!ai.reader?.projectIntakeReplyDraft) return fallback('off');
  if (source.item.sourceType === 'kernel.conversation' && options?.conversationAutoDraft === false) {
    return fallback('off');
  }
  if (source.aiStopped) return fallback('paused');
  if (source.aiBudgetSpent) return fallback('budget');

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return fallback('busy');

  try {
    const out = await ai.reader.projectIntakeReplyDraft(agentInput);
    if (out.aiState === 'budget' || out.aiState === 'off') ticket.refund?.();
    return buildReplyResult(source, language, {
      aiState: out.aiState,
      usedAi: out.usedAi,
      tainted: out.tainted,
      subject: out.subject,
      body: out.body,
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
    console.error('[project-triage-intake-ai] reply draft failed', error instanceof Error ? error.name : typeof error);
    return fallback('unavailable');
  } finally {
    ticket.release();
  }
}
