// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Vy's metered automation NL rule drafter and Tier 2 @Vy non-destructive
// suggestions (#6621, Refs #6617, ADR-0066 D-3). Runs strictly outside DB transactions with tools: [].
import {
  AiBudgetExhaustedError,
  type InboxReader,
  type ProjectAutomationRuleDraftFacts,
  type ProjectAutomationVySuggestFacts,
} from '@ludy/agent';
import type {
  ProjectAutomationAiState,
  ProjectAutomationDraftRuleResult,
  ProjectAutomationVySuggestResult,
} from '@ludy/kernel-contract';
import type {
  ProjectAutomationDraftSource,
  ProjectAutomationVySuggestSource,
} from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectAutomationAi {
  reader: Partial<Pick<InboxReader, 'projectAutomationRuleDraft' | 'projectAutomationVySuggest'>> | null;
  budget: DraftBudget;
}

export function projectAutomationAi(
  reader: ProjectAutomationAi['reader'],
  budget: DraftBudget,
): ProjectAutomationAi {
  return { reader, budget };
}

function emptyDraft(ai: ProjectAutomationAiState): ProjectAutomationDraftRuleResult {
  return { ai, draft: null };
}

function emptySuggest(ai: ProjectAutomationAiState): ProjectAutomationVySuggestResult {
  return { ai, suggestion: null, savedProposal: null };
}

export async function prepareProjectAutomationRuleDraft(
  ai: ProjectAutomationAi,
  orgId: string,
  userId: string,
  source: ProjectAutomationDraftSource,
  promptText: string,
  language: 'vi' | 'en' = 'vi',
): Promise<ProjectAutomationDraftRuleResult> {
  if (!ai.reader?.projectAutomationRuleDraft) return emptyDraft('off');
  if (source.aiStopped) return emptyDraft('paused');
  if (source.aiBudgetSpent) return emptyDraft('budget');

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return emptyDraft('busy');

  const facts: ProjectAutomationRuleDraftFacts = {
    language,
    projectId: source.projectId,
    projectName: source.projectName,
    promptText,
    columns: source.columns,
    labels: source.labels,
    members: source.members,
    cycles: source.cycles,
    customFields: source.customFields,
    templates: source.templates,
    milestones: source.milestones,
    companyGrants: source.companyGrants,
  };

  try {
    const out = await ai.reader.projectAutomationRuleDraft(facts);
    if (out.kind === 'none') {
      console.error(`[project-automation-ai] draft refused: ${out.code}`);
      return emptyDraft(out.code === 'EMPTY' ? 'empty' : 'refused');
    }
    return { ai: 'used', draft: out.draft };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) {
      ticket.refund?.();
      return emptyDraft('budget');
    }
    console.error('[project-automation-ai] draft failed', error instanceof Error ? error.name : typeof error);
    return emptyDraft('failed');
  } finally {
    ticket.release();
  }
}

export async function prepareProjectAutomationVySuggest(
  ai: ProjectAutomationAi,
  orgId: string,
  userId: string,
  source: ProjectAutomationVySuggestSource,
  language: 'vi' | 'en' = 'vi',
): Promise<ProjectAutomationVySuggestResult> {
  if (!ai.reader?.projectAutomationVySuggest) return emptySuggest('off');
  if (source.aiStopped) return emptySuggest('paused');
  if (source.aiBudgetSpent) return emptySuggest('budget');

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return emptySuggest('busy');

  const facts: ProjectAutomationVySuggestFacts = {
    language,
    actionType: source.actionType,
    projectName: source.projectName,
    task: source.task,
    comments: source.comments,
    labels: source.labels,
    shippedTasks: source.shippedTasks,
    portalFeedback: source.portalFeedback,
  };

  try {
    const out = await ai.reader.projectAutomationVySuggest(facts);
    if (out.kind === 'none') {
      console.error(`[project-automation-ai] suggest refused: ${out.code}`);
      return emptySuggest(out.code === 'EMPTY' ? 'empty' : 'refused');
    }
    return { ai: 'used', suggestion: out.suggestion, savedProposal: null };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) {
      ticket.refund?.();
      return emptySuggest('budget');
    }
    console.error('[project-automation-ai] suggest failed', error instanceof Error ? error.name : typeof error);
    return emptySuggest('failed');
  } finally {
    ticket.release();
  }
}
