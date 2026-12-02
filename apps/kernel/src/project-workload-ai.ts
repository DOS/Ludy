// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Vy's transient weekly workload rebalance assist (#2602, #5462, ADR-0061).
// Enforces viewer, empty, AI-off, kill-switch, budget, and DraftBudget gates outside DB transactions.
import {
  AiBudgetExhaustedError,
  type InboxReader,
  type ProjectWorkloadRebalanceAssistFacts,
} from '@ludy/agent';
import type {
  ProjectWorkloadAiState,
  ProjectWorkloadRebalanceAssistResult,
  ProjectWorkloadRebalanceProposal,
} from '@ludy/kernel-contract';
import type { ProjectWorkloadRebalanceAssistSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectWorkloadAi {
  reader: Partial<Pick<InboxReader, 'projectWorkloadRebalanceAssist'>> | null;
  budget: DraftBudget;
}

export function projectWorkloadAi(
  reader: ProjectWorkloadAi['reader'],
  budget: DraftBudget,
): ProjectWorkloadAi {
  return { reader, budget };
}

function emptyResult(ai: ProjectWorkloadAiState): ProjectWorkloadRebalanceAssistResult {
  return { ai, proposals: [] };
}

export async function prepareProjectWorkloadRebalanceAssist(
  ai: ProjectWorkloadAi,
  orgId: string,
  userId: string,
  source: ProjectWorkloadRebalanceAssistSource,
  language: 'vi' | 'en' = 'vi',
): Promise<ProjectWorkloadRebalanceAssistResult> {
  if (!source.aiAllowed) return emptyResult('forbidden');
  if (source.tasks.length === 0) return emptyResult('empty');
  if (!ai.reader?.projectWorkloadRebalanceAssist) return emptyResult('off');
  if (source.aiStopped) return emptyResult('paused');
  if (source.aiBudgetSpent) return emptyResult('budget');

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return emptyResult('busy');

  const facts: ProjectWorkloadRebalanceAssistFacts = {
    language,
    today: source.today,
    window: source.window,
    members: source.members,
    seats: source.seats,
    tasks: source.tasks.map((t) => ({
      taskId: t.taskId,
      projectId: t.projectId,
      projectName: t.projectName,
      title: t.title,
      tainted: t.tainted,
      status: t.status,
      assigneePositionId: t.assigneePositionId,
      assigneeUserId: t.assigneeUserId,
      dueDate: t.dueDate,
      estimatedMinutes: t.estimatedMinutes,
      openBlockerCount: t.openBlockerCount,
      isOverdue: t.isOverdue,
    })),
  };

  const taskById = new Map(source.tasks.map((t) => [t.taskId, t]));
  const seatById = new Map(source.seats.map((s) => [s.positionId, s]));

  try {
    const out = await ai.reader.projectWorkloadRebalanceAssist(facts);
    if (out.kind === 'none') {
      console.error(`[project-workload-ai] rebalance assist refused: ${out.code}`);
      return emptyResult(out.code === 'EMPTY' ? 'empty' : 'refused');
    }

    const proposals: ProjectWorkloadRebalanceProposal[] = [];
    for (const move of out.moves) {
      const task = taskById.get(move.taskId);
      if (!task) continue;
      const targetSeat = move.targetAssigneePositionId ? seatById.get(move.targetAssigneePositionId) : undefined;
      if (move.targetAssigneePositionId && !targetSeat) continue;

      proposals.push({
        proposalId: task.taskId,
        taskId: task.taskId,
        projectId: task.projectId,
        projectName: task.projectName,
        taskTitle: task.title,
        taskTainted: task.tainted,
        revision: task.revision,
        currentAssigneePositionId: task.assigneePositionId,
        currentDueDate: task.dueDate,
        estimatedMinutes: task.estimatedMinutes,
        moveKind: move.moveKind,
        targetAssigneePositionId: targetSeat ? targetSeat.positionId : null,
        targetUserId: targetSeat ? targetSeat.userId : null,
        targetAssigneeLabel: targetSeat ? targetSeat.label : null,
        proposedDue: move.proposedDue,
        reason: move.reason,
        tainted: true,
      });
    }

    if (proposals.length === 0) {
      return emptyResult('empty');
    }
    return {
      ai: 'used',
      proposals,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) {
      ticket.refund?.();
      return emptyResult('budget');
    }
    console.error('[project-workload-ai] rebalance assist failed', error instanceof Error ? error.name : typeof error);
    return emptyResult('failed');
  } finally {
    ticket.release();
  }
}
