// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Vy's Sprint Delivery Insights (#6487, ADR-0065 section D2):
// consumes deterministic analytics + bounded risk/PR samples built under caller RLS,
// applies kill-switch / viewer / budget / rate-limit guards, runs one metered call outside the DB
// transaction when allowed, and returns transient structured insights. Never saves notes on its own.
import {
  AiBudgetExhaustedError,
  type InboxReader,
  type ProjectDeliveryInsightsFacts,
} from '@ludy/agent';
import {
  plainLine,
  vietnamToday,
  type ProjectDeliveryInsightsResult,
  type ProjectDeliveryInsightsState,
} from '@ludy/kernel-contract';
import type { ProjectDeliveryInsightsSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectDeliveryInsightsAi {
  reader: Pick<InboxReader, 'projectDeliveryInsights'> | null;
  budget: DraftBudget;
}

export function projectDeliveryInsightsAi(
  reader: ProjectDeliveryInsightsAi['reader'],
  budget: DraftBudget,
): ProjectDeliveryInsightsAi {
  return { reader, budget };
}

function stateResult(
  state: ProjectDeliveryInsightsState,
  payload?: {
    summary: string;
    risks: string[];
    bottlenecks: string[];
    retroSummary: string;
    suggestedNoteTitle: string;
    suggestedNoteBody: string;
  },
): ProjectDeliveryInsightsResult {
  if (!payload) {
    return {
      ai: state,
      status: state,
      summary: null,
      risks: [],
      bottlenecks: [],
      retroSummary: null,
      suggestedNoteTitle: null,
      suggestedNoteBody: null,
    };
  }
  return {
    ai: state,
    status: state,
    summary: payload.summary,
    risks: payload.risks,
    bottlenecks: payload.bottlenecks,
    retroSummary: payload.retroSummary,
    suggestedNoteTitle: payload.suggestedNoteTitle,
    suggestedNoteBody: payload.suggestedNoteBody,
  };
}

function hasAnalyticsContent(source: ProjectDeliveryInsightsSource): boolean {
  const a = source.analytics;
  if (a.selectedCycle !== null) return true;
  if (a.predictability.cycles.length > 0) return true;
  if (a.leadTime.completedCount > 0) return true;
  if (source.riskTasks.length > 0 || source.stalledPrs.length > 0) return true;
  return a.distribution.byPriority.some((b) => b.totalCount > 0);
}

export async function prepareProjectDeliveryInsights(
  ai: ProjectDeliveryInsightsAi,
  orgId: string,
  userId: string,
  source: ProjectDeliveryInsightsSource,
  language: 'vi' | 'en' = 'vi',
): Promise<ProjectDeliveryInsightsResult> {
  if (!ai.reader) return stateResult('off');
  if (source.aiStopped) return stateResult('paused');
  if (!source.aiAllowed) return stateResult('forbidden');
  if (source.aiBudgetSpent) return stateResult('budget');
  if (!hasAnalyticsContent(source)) return stateResult('empty');

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return stateResult('busy');

  const a = source.analytics;
  const facts: ProjectDeliveryInsightsFacts = {
    language,
    today: vietnamToday(new Date()),
    projectName: plainLine(source.project.name, 180),
    projectStatus: source.project.status,
    cyclesEnabled: a.cyclesEnabled,
    pointsEnabled: a.pointsEnabled,
    selectedCycle: a.selectedCycle
      ? {
          number: a.selectedCycle.number,
          name: plainLine(a.selectedCycle.name, 180),
          status: a.selectedCycle.status,
          startsOn: a.selectedCycle.startsOn,
          endsOn: a.selectedCycle.endsOn,
          totalTasks: a.selectedCycle.totalTasks,
          openTasks: a.selectedCycle.openTasks,
          doneTasks: a.selectedCycle.doneTasks,
          totalPoints: a.selectedCycle.totalPoints,
          donePoints: a.selectedCycle.donePoints,
        }
      : null,
    scopeCreep: a.scopeCreep,
    predictability: {
      averagePredictabilityPct: a.predictability.averagePredictabilityPct,
      cycles: a.predictability.cycles.map((c) => ({
        number: c.number,
        name: plainLine(c.name, 180),
        committedPoints: c.committedPoints,
        completedPoints: c.completedPoints,
        committedTasks: c.committedTasks,
        completedTasks: c.completedTasks,
        ratioPct: c.ratioPct,
      })),
    },
    leadTime: a.leadTime,
    distribution: {
      overdueCount: a.distribution.overdueCount,
      blockedCount: a.distribution.blockedCount,
      stalledPrCount: a.distribution.stalledPrCount,
      byPriority: a.distribution.byPriority,
      byIssueType: a.distribution.byIssueType,
      byMilestone: a.distribution.byMilestone.map((m) => ({
        name: plainLine(m.name || 'Unassigned', 180),
        totalCount: m.totalCount,
        openCount: m.openCount,
        doneCount: m.doneCount,
        totalPoints: m.totalPoints,
      })),
    },
    riskTasks: source.riskTasks.map((t) => ({
      title: plainLine(t.title, 180),
      tainted: t.tainted !== false,
      status: t.status,
      priority: t.priority,
      issueType: t.issueType,
      dueDay: t.due ? vietnamToday(new Date(t.due)) : null,
      blockedCount: t.blockedCount,
    })),
    stalledPrs: source.stalledPrs.map((pr) => ({
      repoFullName: pr.repoFullName,
      externalNumber: pr.externalNumber,
      externalTitle: plainLine(pr.externalTitle, 180),
      externalState: pr.externalState,
      tainted: pr.tainted !== false,
      ageDays: pr.ageDays,
    })),
  };

  try {
    const out = await ai.reader.projectDeliveryInsights(facts);
    if (out.kind === 'none') {
      console.error(`[project-delivery-insights-ai] insights refused: ${out.code}`);
      return stateResult('refused');
    }
    return stateResult('used', {
      summary: out.summary,
      risks: out.risks,
      bottlenecks: out.bottlenecks,
      retroSummary: out.retroSummary,
      suggestedNoteTitle: out.suggestedNoteTitle,
      suggestedNoteBody: out.suggestedNoteBody,
    });
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) {
      ticket.refund?.();
      return stateResult('budget');
    }
    console.error('[project-delivery-insights-ai] insights failed', error instanceof Error ? error.name : typeof error);
    return stateResult('failed');
  } finally {
    ticket.release();
  }
}
