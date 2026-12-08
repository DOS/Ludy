// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestrator for Vy's weekly Goal check-in draft (Wave 15D Slice 3, #7215).
// Consumes the caller-scoped deterministic source built inside the caller's transaction, applies kill-switch,
// AI budget, and rate-limit guards, and falls back to the deterministic 3-bullet summary whenever AI is off,
// over budget, refused, or unavailable. Never writes to the database.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicGoalCheckinDraft,
  type InboxReader,
  type ProjectGoalCheckinDraftInput,
} from '@ludy/agent';
import type { ProjectGoalDraftCheckinOutput } from '@ludy/kernel-contract';
import type { ProjectGoalAiCheckinSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectGoalCheckinAi {
  reader: Pick<InboxReader, 'projectGoalCheckinDraft'> | null;
  budget: DraftBudget;
}

export function projectGoalCheckinAi(
  reader: ProjectGoalCheckinAi['reader'],
  budget: DraftBudget,
): ProjectGoalCheckinAi {
  return { reader, budget };
}

function toDraftInput(
  source: ProjectGoalAiCheckinSource,
  locale: 'vi' | 'en',
): ProjectGoalCheckinDraftInput {
  const { goal, childKrs, recentCheckins } = source;
  return {
    locale,
    title: goal.title,
    quarter: goal.quarter,
    status: goal.status,
    health: goal.health,
    progressMode: goal.progressMode,
    computedProgressPct: goal.computedProgressPct,
    metricType: goal.metricType,
    currentValue: goal.currentValue,
    targetValue: goal.targetValue,
    unit: goal.unit,
    staleCheckin: goal.staleCheckin,
    lastCheckinNote: goal.lastCheckinNote,
    childKrs: childKrs.map((kr) => ({
      title: kr.title,
      status: kr.status,
      health: kr.health,
      computedProgressPct: kr.computedProgressPct,
      staleCheckin: kr.staleCheckin,
    })),
    links: goal.links.map((link) => ({
      projectName: link.projectName,
      milestoneName: link.milestoneName,
      taskTitle: link.taskTitle,
      doneCount: link.doneCount,
      totalCount: link.totalCount,
      overdueCount: link.overdueCount,
      progressPct: link.progressPct,
    })),
    recentCheckins,
  };
}

export async function prepareProjectGoalCheckinDraft(
  ai: ProjectGoalCheckinAi,
  orgId: string,
  userId: string,
  source: ProjectGoalAiCheckinSource,
  locale: 'vi' | 'en' = 'vi',
): Promise<ProjectGoalDraftCheckinOutput> {
  const draftInput = toDraftInput(source, locale);
  const deterministic = buildDeterministicGoalCheckinDraft(draftInput);
  const fallback = (): ProjectGoalDraftCheckinOutput => ({
    goalId: source.goal.id,
    suggestedHealth: deterministic.suggestedHealth,
    summary: deterministic.summary,
    usedAi: false,
    tainted: true,
  });

  if (!ai.reader || source.aiStopped || source.aiBudgetSpent) {
    return fallback();
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return fallback();
  }

  try {
    const out = await ai.reader.projectGoalCheckinDraft(draftInput);
    return {
      goalId: source.goal.id,
      suggestedHealth: out.suggestedHealth,
      summary: out.summary,
      usedAi: out.usedAi,
      tainted: true,
    };
  } catch (error: unknown) {
    if (error instanceof AiMeterMissingError) {
      ticket.refund?.();
      throw error;
    }
    if (error instanceof AiBudgetExhaustedError) {
      return fallback();
    }
    console.error('[project-goal-checkin-ai] draft failed', error instanceof Error ? error.name : typeof error);
    return fallback();
  } finally {
    ticket.release();
  }
}
