// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33C Slice 3 (#10474): Kernel orchestrator for metered @Vy Thread-to-Action & Decision Packager for Messenger.
// Consumes caller-scoped read-only source built inside a DB read transaction under channel RLS, enforces
// forbidden -> empty -> paused -> budget -> off -> busy short-circuits strictly outside any DB transaction
// before spending DraftBudget or calling the model, runs metered Vy generation (projects.messenger_thread_actions)
// under withAiScope, rethrows AiMeterMissingError, maps AiBudgetExhaustedError to aiState: 'budget',
// and degrades fail-closed to deterministic VI/EN output. Strictly read-only: zero DB writes.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicMessengerThreadActions,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectMessengerThreadActionsAgentInput,
  type ProjectMessengerThreadActionsPayload,
} from '@ludy/agent';
import type {
  ProjectMessengerThreadActionsAiState,
  ProjectMessengerThreadActionsFallbackReason,
  ProjectMessengerThreadActionsLanguage,
  ProjectMessengerThreadActionsResult,
} from '@ludy/kernel-contract';
import type { ProjectMessengerThreadActionsSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectMessengerThreadActionsAi {
  reader: Partial<Pick<InboxReader, 'projectMessengerThreadActions'>> | null;
  budget: DraftBudget;
}

export function projectMessengerThreadActionsAi(
  reader: ProjectMessengerThreadActionsAi['reader'],
  budget: DraftBudget,
): ProjectMessengerThreadActionsAi {
  return { reader, budget };
}

export interface PrepareProjectMessengerThreadActionsOptions {
  meter?: AiMeter | null | undefined;
}

export async function prepareProjectMessengerThreadActions(
  ai: ProjectMessengerThreadActionsAi,
  orgId: string,
  userId: string,
  source: ProjectMessengerThreadActionsSource,
  language: ProjectMessengerThreadActionsLanguage = source.language,
  options?: PrepareProjectMessengerThreadActionsOptions,
): Promise<ProjectMessengerThreadActionsResult> {
  const input: ProjectMessengerThreadActionsAgentInput = {
    channelId: source.channelId,
    channelName: source.channelName,
    channelKind: source.channelKind,
    rootMessageId: source.rootMessageId,
    threadPath: source.threadPath,
    projectId: source.projectId,
    projectName: source.projectName,
    language,
    asOfDate: source.asOfDate,
    allowedVisibilities: source.allowedVisibilities,
    defaultVisibility: source.defaultVisibility,
    truncatedMessagesCount: source.truncatedMessagesCount,
    messages: source.messages,
  };

  const buildResult = (
    payload: ProjectMessengerThreadActionsPayload,
    sourceKind: 'ai' | 'deterministic',
    aiState: ProjectMessengerThreadActionsAiState,
    fallbackReason?: ProjectMessengerThreadActionsFallbackReason,
  ): ProjectMessengerThreadActionsResult => ({
    channelId: source.channelId,
    rootMessageId: source.rootMessageId,
    projectId: source.projectId,
    language,
    asOfDate: source.asOfDate,
    messageCount: source.messageCount,
    truncatedMessagesCount: source.truncatedMessagesCount,
    aiState,
    source: sourceKind,
    ...(fallbackReason ? { fallbackReason } : {}),
    tainted: true,
    humanApprovalRequired: true,
    summary: payload.summary,
    proposedTasks: payload.proposedTasks,
    decisionNoteDraft: payload.decisionNoteDraft,
  });

  const deterministicFallback = (
    reason: ProjectMessengerThreadActionsFallbackReason,
  ): ProjectMessengerThreadActionsResult =>
    buildResult(
      buildDeterministicMessengerThreadActions(input, reason),
      'deterministic',
      reason,
      reason,
    );

  // Strict short-circuit order before spending DraftBudget or calling the model:
  // forbidden -> empty -> paused -> budget -> off -> busy.
  if (!source.aiAllowed) {
    return deterministicFallback('forbidden');
  }
  if (source.messages.length === 0) {
    return deterministicFallback('empty');
  }
  if (source.aiStopped) {
    return deterministicFallback('paused');
  }
  if (source.aiBudgetSpent) {
    return deterministicFallback('budget');
  }
  if (!ai.reader?.projectMessengerThreadActions) {
    return deterministicFallback('off');
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return deterministicFallback('busy');
  }

  const runReader = () => ai.reader!.projectMessengerThreadActions!(input);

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
      const mappedReason: ProjectMessengerThreadActionsFallbackReason =
        out.fallbackReason === 'budget'
          ? 'budget'
          : out.fallbackReason === 'off'
            ? 'off'
            : out.fallbackReason === 'paused'
              ? 'paused'
              : out.fallbackReason === 'busy'
                ? 'busy'
                : out.fallbackReason === 'empty'
                  ? 'empty'
                  : out.fallbackReason === 'forbidden'
                    ? 'forbidden'
                    : out.fallbackReason === 'refused'
                      ? 'refused'
                      : 'failed';
      return buildResult(out, 'deterministic', mappedReason, mappedReason);
    }

    return buildResult(out, 'ai', 'used');
  } catch (error: unknown) {
    ticket.refund?.();
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof AiBudgetExhaustedError) {
      return deterministicFallback('budget');
    }
    console.error(
      '[project-messenger-thread-actions-ai] thread packaging failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('failed');
  } finally {
    ticket.release();
  }
}
