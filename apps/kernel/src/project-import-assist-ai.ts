// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36D Slice 3 (#11628): Kernel orchestrator for metered @Vy Project Import Cleanup &
// Smart Column/Status Mapping Assistant.
// Consumes caller-RLS access metadata from projects.import_assist.source, enforces
// forbidden/off/paused/budget/busy pre-check short-circuits strictly outside any DB transaction
// before consuming model tokens, runs metered Vy mapping under withAiScope ('projects.import_assist'),
// and degrades fail-closed to 100% deterministic VI/EN alias mapping & cleanup notes.
// Strictly read-only: zero DB writes.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  PROJECT_IMPORT_ASSIST_AGENT,
  PROJECT_IMPORT_ASSIST_OPERATION,
  buildDeterministicProjectImportAssist,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectImportAssistAgentInput,
} from '@ludy/agent';
import type {
  ProjectImportAssistAiState,
  ProjectImportAssistFallbackReason,
  ProjectImportAssistResult,
} from '@ludy/kernel-contract';
import type { ProjectImportAssistSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectImportAssistAi {
  reader: Partial<Pick<InboxReader, 'projectImportAssist'>> | null;
  budget: DraftBudget;
}

export function projectImportAssistAi(
  reader: ProjectImportAssistAi['reader'],
  budget: DraftBudget,
): ProjectImportAssistAi {
  return { reader, budget };
}

export interface PrepareProjectImportAssistOptions {
  meter?: AiMeter | null | undefined;
}

function mapAgentFallbackReason(
  reason: 'off' | 'budget' | 'refused' | 'unavailable' | undefined,
): ProjectImportAssistFallbackReason {
  if (reason === 'budget') return 'budget';
  if (reason === 'off') return 'off';
  if (reason === 'refused') return 'refused';
  return 'unavailable';
}

export async function prepareProjectImportAssist(
  ai: ProjectImportAssistAi,
  orgId: string,
  userId: string,
  source: ProjectImportAssistSource,
  options?: PrepareProjectImportAssistOptions,
): Promise<ProjectImportAssistResult> {
  const input: ProjectImportAssistAgentInput = {
    locale: source.locale,
    format: source.format,
    headers: source.headers,
    sampleRows: source.sampleRows,
    distinctStatuses: source.distinctStatuses,
    duplicateCount: source.duplicateCount,
    overdueCount: source.overdueCount,
    ...(source.totalRowCount !== null ? { totalRowCount: source.totalRowCount } : {}),
  };

  const buildResult = (
    payload: {
      columnMappings: ProjectImportAssistResult['columnMappings'];
      statusMappings: ProjectImportAssistResult['statusMappings'];
      summary: string;
      cleanupNotes: ProjectImportAssistResult['cleanupNotes'];
      piiRedactedCount: number;
    },
    sourceKind: 'ai' | 'deterministic',
    aiState: ProjectImportAssistAiState,
    fallbackReason?: ProjectImportAssistFallbackReason,
  ): ProjectImportAssistResult => ({
    agent: PROJECT_IMPORT_ASSIST_AGENT,
    operation: PROJECT_IMPORT_ASSIST_OPERATION,
    locale: source.locale,
    format: source.format,
    columnMappings: payload.columnMappings,
    statusMappings: payload.statusMappings,
    summary: payload.summary,
    cleanupNotes: payload.cleanupNotes,
    piiRedactedCount: payload.piiRedactedCount,
    source: sourceKind,
    aiState,
    ...(fallbackReason ? { fallbackReason } : {}),
    tainted: true,
    humanApprovalRequired: true,
  });

  const deterministicFallback = (
    reason: ProjectImportAssistFallbackReason,
  ): ProjectImportAssistResult =>
    buildResult(buildDeterministicProjectImportAssist(input), 'deterministic', reason, reason);

  if (!source.aiAllowed) {
    return deterministicFallback('forbidden');
  }
  if (!ai.reader?.projectImportAssist) {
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

  const runReader = () => ai.reader!.projectImportAssist!(input);

  try {
    const out = options?.meter
      ? await withAiScope({ orgId, meter: options.meter }, runReader)
      : await runReader();

    if (out.source === 'deterministic') {
      if (out.fallbackReason === 'budget' || out.fallbackReason === 'off') {
        ticket.refund?.();
      }
      const mappedReason = mapAgentFallbackReason(out.fallbackReason);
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
      '[project-import-assist-ai] import assist failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('unavailable');
  } finally {
    ticket.release();
  }
}
