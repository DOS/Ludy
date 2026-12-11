// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestrator for @Vy Async Project Comms Thread Digest & Action-Task Extractor (Wave 15G Slice 3, #7719).
// Consumes caller-scoped source data built inside the caller's transaction (after WRITERS/archived/private checks),
// applies kill-switch, AI budget, and rate-limit guards, and falls back deterministically whenever AI is off or over budget.
// Strictly read-only: never writes to the database.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicCommsThreadDigest,
  type InboxReader,
  type ProjectCommsDigestFallbackReason,
  type ProjectCommsThreadDigestInput,
} from '@ludy/agent';
import type { ProjectCommsThreadDigestResult } from '@ludy/kernel-contract';
import type { ProjectCommsAiDigestSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectCommsAi {
  reader: Partial<Pick<InboxReader, 'projectCommsThreadDigest'>> | null;
  budget: DraftBudget;
}

export function projectCommsAi(reader: ProjectCommsAi['reader'], budget: DraftBudget): ProjectCommsAi {
  return { reader, budget };
}

export async function prepareProjectCommsThreadDigest(
  ai: ProjectCommsAi,
  orgId: string,
  userId: string,
  source: ProjectCommsAiDigestSource,
  locale: 'vi' | 'en' = 'vi',
): Promise<ProjectCommsThreadDigestResult> {
  const input: ProjectCommsThreadDigestInput = {
    locale,
    projectName: source.projectName,
    channelName: source.channelName,
    threadTitle: source.threadTitle,
    threadStatus: source.threadStatus,
    messages: source.messages,
  };

  const fallback = (fallbackReason?: ProjectCommsDigestFallbackReason): ProjectCommsThreadDigestResult => {
    const det = buildDeterministicCommsThreadDigest(input);
    return {
      projectId: source.projectId,
      threadId: source.threadId,
      summary: det.summary,
      decisions: det.decisions,
      openQuestions: det.openQuestions,
      suggestedTasks: det.suggestedTasks,
      source: 'deterministic',
      ...(fallbackReason ? { fallbackReason } : {}),
      tainted: true,
    };
  };

  if (source.messages.length === 0) {
    return fallback();
  }

  if (!ai.reader?.projectCommsThreadDigest || source.aiStopped) {
    return fallback('ai_off');
  }
  if (source.aiBudgetSpent) {
    return fallback('budget_exceeded');
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return fallback('unavailable');
  }

  try {
    const out = await ai.reader.projectCommsThreadDigest(input);
    if (out.source === 'deterministic') {
      ticket.refund?.();
    }
    return {
      projectId: source.projectId,
      threadId: source.threadId,
      summary: out.summary,
      decisions: out.decisions,
      openQuestions: out.openQuestions,
      suggestedTasks: out.suggestedTasks,
      source: out.source,
      ...(out.fallbackReason ? { fallbackReason: out.fallbackReason } : {}),
      tainted: true,
    };
  } catch (error: unknown) {
    ticket.refund?.();
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof AiBudgetExhaustedError) {
      return fallback('budget_exceeded');
    }
    console.error('[project-comms-ai] threadDigest failed', error instanceof Error ? error.name : typeof error);
    return fallback('unavailable');
  } finally {
    ticket.release();
  }
}
