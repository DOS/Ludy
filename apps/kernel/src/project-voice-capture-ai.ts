// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36D Slice 2 (#11627): Kernel orchestrator for metered @Vy Voice-to-Task structuring.
// Consumes caller-scoped RLS context loaded inside a read transaction, enforces viewer/forbidden/
// off/paused/budget/busy pre-check short-circuits strictly outside any DB transaction before
// consuming model tokens, runs metered Vy structuring ('projects.voice_capture') under withAiScope,
// intersects returned projectId/listId strictly against caller-writable candidates, and degrades
// fail-closed to the 100% deterministic VI/EN parser. Zero DB writes.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PROJECT_VOICE_CAPTURE_AGENT,
  PROJECT_VOICE_CAPTURE_OPERATION,
  buildDeterministicProjectVoiceCapture,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectVoiceCaptureAgentInput,
  type ProjectVoiceCaptureDraftAgent,
} from '@ludy/agent';
import {
  DEFAULT_TIME_ZONE,
  type ProjectVoiceCaptureAiState,
  type ProjectVoiceCaptureFallbackReason,
  type ProjectVoiceCaptureInput,
  type ProjectVoiceCaptureResult,
} from '@ludy/kernel-contract';
import type { ProjectVoiceCaptureContextSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

interface ProjectVoiceCaptureAi {
  reader: Partial<Pick<InboxReader, 'projectVoiceCapture'>> | null;
  budget: DraftBudget;
}

export function projectVoiceCaptureAi(
  reader: ProjectVoiceCaptureAi['reader'],
  budget: DraftBudget,
): ProjectVoiceCaptureAi {
  return { reader, budget };
}

interface PrepareProjectVoiceCaptureOptions {
  meter?: AiMeter | null | undefined;
  now?: Date | undefined;
}

function mapAgentFallbackReason(
  reason: 'off' | 'budget' | 'refused' | 'unavailable' | undefined,
): ProjectVoiceCaptureFallbackReason {
  if (reason === 'budget') return 'budget';
  if (reason === 'off') return 'off';
  if (reason === 'refused') return 'refused';
  return 'unavailable';
}

function clampDraftToAllowlist(
  draft: ProjectVoiceCaptureDraftAgent,
  source: ProjectVoiceCaptureContextSource,
): ProjectVoiceCaptureDraftAgent {
  const projectMap = new Map(source.projects.map((p) => [p.id.toLowerCase(), p]));
  const listMap = new Map(source.lists.map((l) => [l.id.toLowerCase(), l]));

  if (draft.target === 'project_task') {
    const matchedProject =
      source.canCreateProjectTask && draft.projectId
        ? (projectMap.get(draft.projectId.toLowerCase()) ?? null)
        : null;
    return {
      ...draft,
      projectId: matchedProject?.id ?? null,
      projectName: matchedProject ? draft.projectName : null,
      listId: null,
      listName: null,
    };
  }

  const matchedList =
    source.canCreateTodo && draft.listId
      ? (listMap.get(draft.listId.toLowerCase()) ?? null)
      : null;
  return {
    ...draft,
    projectId: null,
    projectName: null,
    listId: matchedList?.id ?? null,
    listName: matchedList ? draft.listName : null,
  };
}

export async function prepareProjectVoiceCapture(
  ai: ProjectVoiceCaptureAi,
  orgId: string,
  userId: string,
  source: ProjectVoiceCaptureContextSource,
  request: ProjectVoiceCaptureInput,
  options?: PrepareProjectVoiceCaptureOptions,
): Promise<ProjectVoiceCaptureResult> {
  const locale: 'vi' | 'en' = request.locale ?? 'vi';
  const timeZone = request.timeZone ?? DEFAULT_TIME_ZONE;
  const nowIso = (options?.now ?? new Date()).toISOString();

  const input: ProjectVoiceCaptureAgentInput = {
    locale,
    timeZone,
    nowIso,
    transcript: request.transcript,
    notesEnabled: source.notesEnabled,
    canCreateTodo: source.canCreateTodo,
    canCreateProjectTask: source.canCreateProjectTask,
    preferredTarget: request.preferredTarget,
    preferredProjectId: request.preferredProjectId,
    preferredListId: request.preferredListId,
    projects: source.projects,
    lists: source.lists,
  };

  const buildResult = (
    draft: ProjectVoiceCaptureDraftAgent,
    sourceKind: 'ai' | 'deterministic',
    aiState: ProjectVoiceCaptureAiState,
    fallbackReason?: ProjectVoiceCaptureFallbackReason,
  ): ProjectVoiceCaptureResult => ({
    agent: PROJECT_VOICE_CAPTURE_AGENT,
    operation: PROJECT_VOICE_CAPTURE_OPERATION,
    locale,
    timeZone,
    draft: clampDraftToAllowlist(draft, source),
    notesEnabled: source.notesEnabled,
    canCreateTodo: source.canCreateTodo,
    canCreateProjectTask: source.canCreateProjectTask,
    projects: source.projects,
    lists: source.lists,
    source: sourceKind,
    aiState,
    ...(fallbackReason ? { fallbackReason } : {}),
    tainted: true,
    humanApprovalRequired: true,
  });

  const deterministicFallback = (
    reason: ProjectVoiceCaptureFallbackReason,
  ): ProjectVoiceCaptureResult =>
    buildResult(buildDeterministicProjectVoiceCapture(input), 'deterministic', reason, reason);

  // Viewers and members without vy.use receive deterministic parsing with zero AI spend.
  if (!source.aiAllowed) {
    return deterministicFallback('forbidden');
  }
  if (!ai.reader?.projectVoiceCapture) {
    return deterministicFallback('off');
  }
  if (source.aiStopped) {
    return deterministicFallback('paused');
  }
  if (source.aiBudgetSpent) {
    return deterministicFallback('budget');
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return deterministicFallback('busy');
  }

  const runReader = () => ai.reader!.projectVoiceCapture!(input);

  try {
    const out = options?.meter
      ? await withAiScope({ orgId, meter: options.meter }, runReader)
      : await runReader();

    if (out.source === 'deterministic') {
      if (out.fallbackReason === 'budget' || out.fallbackReason === 'off') {
        ticket.refund?.();
      }
      const mappedReason = mapAgentFallbackReason(out.fallbackReason);
      return buildResult(out.draft, 'deterministic', mappedReason, mappedReason);
    }

    return buildResult(out.draft, 'ai', 'used');
  } catch (error: unknown) {
    ticket.refund?.();
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof AiBudgetExhaustedError) {
      return deterministicFallback('budget');
    }
    console.error(
      '[project-voice-capture-ai] voice capture structuring failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('unavailable');
  } finally {
    ticket.release();
  }
}
