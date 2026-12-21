// SPDX-License-Identifier: AGPL-3.0-only
// Kernel AI orchestrator for Wave 32D Slice 3 (#10296):
// Metered @Vy Bulk Triage Helper on Multi-Select Bar.
// Strictly read-only, proposal-only, executed outside any DB transaction:
//   - Receives the RLS/project_visibility/le_scope-filtered source from projects.task.bulk_triage_source.
//   - Short-circuits pre-checks (kill switch -> 'paused', budget exhausted -> 'budget', AI off -> 'off')
//     BEFORE consuming DraftBudget or calling the model (zero tokens).
//   - Enforces per-user DraftBudget ('busy') and 100% deterministic fallback on refusal or provider error.
//   - Always returns tainted: true and humanApprovalRequired: true; zero DB mutations.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicProjectBulkTriage,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type ProjectBulkTriageFallbackReason,
  type ProjectBulkTriageInput,
} from '@ludy/agent';
import type {
  ProjectBulkTriageAiState,
  ProjectBulkTriageSuggestResult,
} from '@ludy/kernel-contract';
import type { ProjectTaskBulkTriageSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectBulkTriageAi {
  reader: Partial<Pick<InboxReader, 'projectBulkTriageSuggest'>> | null;
  budget: DraftBudget;
}

export function projectBulkTriageAi(
  reader: Partial<Pick<InboxReader, 'projectBulkTriageSuggest'>> | null,
  budget: DraftBudget,
): ProjectBulkTriageAi {
  return { reader, budget };
}

export interface PrepareBulkTriageSuggestOptions {
  meter?: AiMeter | null | undefined;
}

function mapFallbackReasonToAiState(
  reason: ProjectBulkTriageFallbackReason | undefined,
): ProjectBulkTriageAiState {
  if (reason === 'refused') return 'refused';
  if (reason === 'budget_exceeded') return 'budget';
  if (reason === 'paused') return 'paused';
  if (reason === 'busy') return 'busy';
  if (reason === 'ai_off') return 'off';
  return 'failed';
}

/**
 * Prepares a bulk triage proposal via Vy (projects.bulk_triage_suggest).
 * Zero DB mutations; human explicitly stages into the bulk bar or applies via projects.task.bulk_update.
 */
export async function prepareBulkTriageSuggest(
  ai: ProjectBulkTriageAi,
  orgId: string,
  userId: string,
  source: ProjectTaskBulkTriageSource,
  locale: 'vi' | 'en' = 'vi',
  options: PrepareBulkTriageSuggestOptions = {},
): Promise<ProjectBulkTriageSuggestResult> {
  const input: ProjectBulkTriageInput = {
    locale,
    projectName: source.projectName,
    cyclesEnabled: source.cyclesEnabled,
    tasks: source.tasks.map((t) => ({
      taskId: t.taskId,
      title: t.title,
      description: t.description,
      status: t.status,
      columnId: t.columnId,
      priority: t.priority,
      issueType: t.issueType,
      assigneePositionId: t.assigneePositionId,
      milestoneId: t.milestoneId,
      cycleId: t.cycleId,
      tainted: t.tainted,
      checkedOut: t.checkedOut,
      existingLabelIds: t.existingLabelIds,
      existingLabelCount: t.existingLabelCount,
    })),
    columns: source.columns.map((c) => ({
      id: c.id,
      name: c.name,
      taskStatus: c.taskStatus,
    })),
    seats: source.seats.map((s) => ({
      id: s.id,
      title: s.title,
      holderName: s.holderName,
      isAgent: s.isAgent,
      onProject: s.onProject,
    })),
    milestones: source.milestones.map((m) => ({
      id: m.id,
      name: m.name,
      status: m.status,
      targetOn: m.targetOn,
    })),
    cycles: source.cyclesEnabled
      ? source.cycles.map((c) => ({
          id: c.id,
          number: c.number,
          name: c.name,
          status: c.status,
        }))
      : [],
    labels: source.labels.map((l) => ({
      id: l.id,
      name: l.name,
    })),
  };

  const fallback = (
    aiState: ProjectBulkTriageAiState,
    fallbackReason: ProjectBulkTriageFallbackReason,
  ): ProjectBulkTriageSuggestResult => ({
    projectId: source.projectId,
    locale,
    taskCount: source.tasks.length,
    checkedOutCount: source.checkedOutCount,
    proposal: buildDeterministicProjectBulkTriage(input),
    source: 'deterministic',
    aiState,
    fallbackReason,
    tainted: true,
    humanApprovalRequired: true,
  });

  if (source.aiStopped) {
    return fallback('paused', 'paused');
  }
  if (source.aiBudgetSpent) {
    return fallback('budget', 'budget_exceeded');
  }
  if (!ai.reader?.projectBulkTriageSuggest) {
    return fallback('off', 'ai_off');
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return fallback('busy', 'busy');
  }

  const runReader = () => ai.reader!.projectBulkTriageSuggest!(input);

  try {
    const out = options.meter
      ? await withAiScope({ orgId, meter: options.meter }, runReader)
      : await runReader();

    if (
      out.source === 'deterministic' &&
      (out.fallbackReason === 'ai_off' || out.fallbackReason === 'budget_exceeded')
    ) {
      ticket.refund?.();
    }

    const aiState: ProjectBulkTriageAiState =
      out.source === 'ai' ? 'used' : mapFallbackReasonToAiState(out.fallbackReason);

    return {
      projectId: source.projectId,
      locale,
      taskCount: source.tasks.length,
      checkedOutCount: source.checkedOutCount,
      proposal: out.proposal,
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
      '[project-bulk-triage-ai] vyBulkTriageSuggest failed',
      error instanceof Error ? error.name : typeof error,
    );
    return fallback('failed', 'unavailable');
  } finally {
    ticket.release();
  }
}
