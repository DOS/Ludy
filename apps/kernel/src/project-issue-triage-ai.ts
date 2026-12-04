// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Vy's metered issue triage & duplicate suggestion proposal (#6341, ADR-0064).
// Runs strictly outside DB transactions inside withAiScope + metered('projects.issue_triage_suggest') with tools: [].
// Never mutates tasks or proposals automatically: returns a validated transient proposal that humans apply explicitly.
import {
  AiBudgetExhaustedError,
  type InboxReader,
  type ProjectIssueTriageFacts,
} from '@ludy/agent';
import type {
  ProjectIssueTriageAiState,
  ProjectIssueTriageDuplicate,
  ProjectIssueTriageSuggestResult,
  ProjectLabelSummary,
} from '@ludy/kernel-contract';
import type { ProjectIssueTriageSuggestSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectIssueTriageAi {
  reader: Partial<Pick<InboxReader, 'projectIssueTriageSuggest'>> | null;
  budget: DraftBudget;
}

export function projectIssueTriageAi(
  reader: ProjectIssueTriageAi['reader'],
  budget: DraftBudget,
): ProjectIssueTriageAi {
  return { reader, budget };
}

function empty(ai: ProjectIssueTriageAiState): ProjectIssueTriageSuggestResult {
  return { ai, proposal: null };
}

export async function prepareProjectIssueTriageSuggest(
  ai: ProjectIssueTriageAi,
  orgId: string,
  userId: string,
  source: ProjectIssueTriageSuggestSource,
  language: 'vi' | 'en' = 'vi',
): Promise<ProjectIssueTriageSuggestResult> {
  if (!ai.reader?.projectIssueTriageSuggest) return empty('off');
  if (source.aiStopped) return empty('paused');
  if (source.aiBudgetSpent) return empty('budget');

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return empty('busy');

  const labelById = new Map<string, ProjectLabelSummary>();
  for (const label of source.labels) labelById.set(label.id, label);

  const taskById = new Map<string, ProjectIssueTriageDuplicate>();
  for (const task of source.candidateTasks) taskById.set(task.taskId, task);

  const facts: ProjectIssueTriageFacts = {
    language,
    projectName: source.projectName,
    issue: source.issue,
    candidates: {
      labels: source.labels.map((label) => ({ labelId: label.id, name: label.name })),
      tasks: source.candidateTasks.map((task) => ({
        taskId: task.taskId,
        taskKey: task.taskKey,
        title: task.title,
        status: task.status,
        tainted: task.tainted,
      })),
    },
  };

  try {
    const out = await ai.reader.projectIssueTriageSuggest(facts);
    if (out.kind === 'none') {
      console.error(`[project-issue-triage-ai] refused: ${out.code}`);
      return empty(out.code === 'EMPTY' ? 'empty' : 'refused');
    }

    const labels: ProjectLabelSummary[] = [];
    for (const labelId of out.proposal.labelIds) {
      const label = labelById.get(labelId);
      if (!label) return empty('refused');
      labels.push(label);
    }

    const possibleDuplicates: ProjectIssueTriageDuplicate[] = [];
    for (const duplicateTaskId of out.proposal.possibleDuplicateTaskIds) {
      const task = taskById.get(duplicateTaskId);
      if (!task) return empty('refused');
      possibleDuplicates.push(task);
    }

    return {
      ai: 'used',
      proposal: {
        issueType: out.proposal.issueType,
        priority: out.proposal.priority,
        labels,
        possibleDuplicates,
        reason: out.proposal.reason,
      },
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) {
      ticket.refund?.();
      return empty('budget');
    }
    console.error('[project-issue-triage-ai] failed', error instanceof Error ? error.name : typeof error);
    return empty('failed');
  } finally {
    ticket.release();
  }
}
