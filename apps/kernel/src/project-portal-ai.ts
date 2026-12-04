// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Vy's client portal status update draft (#5894, parent #2603, ADR-0062).
// Runs deterministic DB/budget checks first, calls metered InboxReader outside transactions,
// and never writes or publishes a draft automatically (human reviews, edits, saves, and publishes).
import {
  AiBudgetExhaustedError,
  filterPortalStatusTasksForVy,
  type InboxReader,
  type PortalStatusDraftFacts,
} from '@ludy/agent';
import type { ProjectPortalUpdateDraftWithVyResult } from '@ludy/kernel-contract';
import type { ProjectPortalStatusDraftSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectPortalAi {
  reader: Partial<Pick<InboxReader, 'portalStatusDraft'>> | null;
  budget: DraftBudget;
}

export function projectPortalAi(
  reader: ProjectPortalAi['reader'],
  budget: DraftBudget,
): ProjectPortalAi {
  return { reader, budget };
}

export async function preparePortalStatusDraft(
  ai: ProjectPortalAi,
  orgId: string,
  userId: string,
  source: ProjectPortalStatusDraftSource,
  language: 'vi' | 'en' = 'vi',
  periodLabel?: string,
): Promise<ProjectPortalUpdateDraftWithVyResult> {
  const empty = (state: ProjectPortalUpdateDraftWithVyResult['ai']): ProjectPortalUpdateDraftWithVyResult => ({
    ai: state,
    title: null,
    bodyMd: null,
  });

  if (!ai.reader?.portalStatusDraft) return empty('off');
  if (source.aiStopped) return empty('paused');
  if (source.aiBudgetSpent) return empty('budget');
  const safeTasks = filterPortalStatusTasksForVy(source.tasks);
  if (safeTasks.length === 0 && source.feedback.length === 0) return empty('empty');

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return empty('busy');

  const facts: PortalStatusDraftFacts = {
    language,
    portalLabel: source.portalLabel,
    projectName: source.projectName,
    periodLabel: periodLabel?.trim() || source.todayVn,
    today: source.todayVn,
    tasks: safeTasks,
    feedback: source.feedback,
  };

  try {
    const out = await ai.reader.portalStatusDraft(facts);
    if (out.kind === 'none') {
      console.error(`[project-portal-ai] status draft refused: ${out.code}`);
      return empty(out.code === 'EMPTY' ? 'empty' : 'refused');
    }
    return {
      ai: 'used',
      title: out.title,
      bodyMd: out.bodyMd,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return empty('budget');
    console.error('[project-portal-ai] status draft failed', error instanceof Error ? error.name : typeof error);
    return empty('failed');
  } finally {
    ticket.release();
  }
}
