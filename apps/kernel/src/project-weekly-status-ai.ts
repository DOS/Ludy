// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Vy's weekly status of one project (projects P6, #2597): consumes the deterministic source
// built inside the member's own transaction, applies model availability / kill-switch / viewer / budget / rate-limit
// guards, runs one metered model call outside the transaction when permitted, and always returns the exact code counts
// and task lists even when Vy's summary is off, paused, budget-exhausted, refused or failed. Nothing is stored or sent.
import {
  AiBudgetExhaustedError,
  PROJECT_WEEKLY_STATUS_COLUMN_CHARS,
  PROJECT_WEEKLY_STATUS_COMMENT_CHARS,
  PROJECT_WEEKLY_STATUS_TITLE_CHARS,
  buildDeterministicProjectWeeklyStatus,
  type InboxReader,
  type ProjectWeeklyStatusFacts,
  type ProjectWeeklyStatusTaskFact,
} from '@ludy/agent';
import {
  PROJECT_WEEKLY_STATUS_SUMMARY_MAX,
  plainLine,
  vietnamToday,
  type ProjectWeeklyStatus,
  type ProjectWeeklyStatusAudience,
  type ProjectWeeklyStatusBudgetHealth,
  type ProjectWeeklyStatusState,
  type ProjectWeeklyStatusTask,
} from '@ludy/kernel-contract';
import type { ProjectWeeklyStatusSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectWeeklyStatusAi {
  reader: Pick<InboxReader, 'projectWeeklyStatus'> | null;
  budget: DraftBudget;
}

export function projectWeeklyStatusAi(
  reader: ProjectWeeklyStatusAi['reader'],
  budget: DraftBudget,
): ProjectWeeklyStatusAi {
  return { reader, budget };
}

export function toProjectTaskFacts(tasks: readonly ProjectWeeklyStatusTask[]): ProjectWeeklyStatusTaskFact[] {
  return tasks.map((task) => ({
    title: plainLine(task.title, PROJECT_WEEKLY_STATUS_TITLE_CHARS),
    tainted: task.tainted !== false,
    status: task.status,
    dueDay: task.due ? vietnamToday(new Date(task.due)) : null,
    commentCount: task.commentCount,
    latestComment: task.latestComment ? plainLine(task.latestComment, PROJECT_WEEKLY_STATUS_COMMENT_CHARS) || null : null,
  }));
}

function sanitizeContractBudgetHealth(
  audience: ProjectWeeklyStatusAudience,
  budgetHealth: ProjectWeeklyStatusBudgetHealth | undefined,
): ProjectWeeklyStatusBudgetHealth | undefined {
  if (!budgetHealth) return undefined;
  const safeBase: ProjectWeeklyStatusBudgetHealth = {
    hasBudget: budgetHealth.hasBudget,
    billingMode: budgetHealth.billingMode,
    currency: budgetHealth.currency,
    budgetAmount: budgetHealth.budgetAmount,
    spentAmount: budgetHealth.spentAmount,
    remainingAmount: budgetHealth.remainingAmount,
    burnPct: budgetHealth.burnPct,
    budgetHours: budgetHealth.budgetHours,
    hoursUsed: budgetHealth.hoursUsed,
    remainingHours: budgetHealth.remainingHours,
    hoursBurnPct: budgetHealth.hoursBurnPct,
    status: budgetHealth.status,
  };
  if (audience === 'client') {
    return budgetHealth.hasBudget ? safeBase : undefined;
  }
  if (budgetHealth.hasCostData === false || budgetHealth.totalActualCostAmount === undefined) {
    return budgetHealth.hasBudget ? safeBase : undefined;
  }
  return {
    ...safeBase,
    ...(budgetHealth.laborCostAmount !== undefined ? { laborCostAmount: budgetHealth.laborCostAmount } : {}),
    ...(budgetHealth.expenseTotalAmount !== undefined ? { expenseTotalAmount: budgetHealth.expenseTotalAmount } : {}),
    totalActualCostAmount: budgetHealth.totalActualCostAmount,
    ...(budgetHealth.grossMarginAmount !== undefined ? { grossMarginAmount: budgetHealth.grossMarginAmount } : {}),
    ...(budgetHealth.grossMarginPct !== undefined ? { grossMarginPct: budgetHealth.grossMarginPct } : {}),
    ...(budgetHealth.costBurnPct !== undefined ? { costBurnPct: budgetHealth.costBurnPct } : {}),
    ...(budgetHealth.costAlertTier !== undefined ? { costAlertTier: budgetHealth.costAlertTier } : {}),
    ...(budgetHealth.marginStatus !== undefined ? { marginStatus: budgetHealth.marginStatus } : {}),
    ...(budgetHealth.weeklyBurnRateAmount !== undefined ? { weeklyBurnRateAmount: budgetHealth.weeklyBurnRateAmount } : {}),
    ...(budgetHealth.estimatedRunwayWeeks !== undefined ? { estimatedRunwayWeeks: budgetHealth.estimatedRunwayWeeks } : {}),
    ...(budgetHealth.expenseCount !== undefined ? { expenseCount: budgetHealth.expenseCount } : {}),
    ...(budgetHealth.hasCostData !== undefined ? { hasCostData: budgetHealth.hasCostData } : {}),
  };
}

function buildWeeklyStatusFacts(
  source: ProjectWeeklyStatusSource,
  language: 'vi' | 'en',
  audience: ProjectWeeklyStatusAudience,
  safeBudgetHealth: ProjectWeeklyStatusBudgetHealth | undefined,
): ProjectWeeklyStatusFacts {
  const bottlenecks = source.bottlenecks ?? [];
  return {
    language,
    audience,
    projectName: plainLine(source.project.name, PROJECT_WEEKLY_STATUS_TITLE_CHARS),
    projectStatus: source.project.status,
    window: {
      from: source.window.from,
      to: source.window.to,
      nextFrom: source.window.nextFrom,
      nextTo: source.window.nextTo,
    },
    counts: source.counts,
    ...(source.columns && source.columns.length > 0
      ? {
          columns: source.columns.map((col) => ({
            ...col,
            name: plainLine(col.name, PROJECT_WEEKLY_STATUS_COLUMN_CHARS),
          })),
        }
      : {}),
    ...(source.timeThisWeek ? { timeThisWeek: source.timeThisWeek } : {}),
    ...(source.goals && source.goals.length > 0
      ? {
          goals: source.goals.map((g) => ({
            title: plainLine(g.title, PROJECT_WEEKLY_STATUS_TITLE_CHARS),
            quarter: g.quarter,
            status: g.status,
            computedProgressPct: g.computedProgressPct,
          })),
        }
      : {}),
    ...(safeBudgetHealth ? { budgetHealth: safeBudgetHealth } : {}),
    tasks: {
      doneThisWeek: toProjectTaskFacts(source.tasks.doneThisWeek),
      overdue: toProjectTaskFacts(source.tasks.overdue),
      waiting: toProjectTaskFacts(source.tasks.waiting),
      dueNextWeek: toProjectTaskFacts(source.tasks.dueNextWeek),
    },
    ...(bottlenecks.length > 0
      ? {
          bottlenecks: bottlenecks.map((item) => ({
            title: plainLine(item.title, PROJECT_WEEKLY_STATUS_TITLE_CHARS),
            tainted: item.tainted !== false,
            status: item.status,
            dueDay: item.due ? vietnamToday(new Date(item.due)) : null,
            blockedCount: item.blockedCount,
          })),
        }
      : {}),
  };
}

async function generateSummary(
  ai: ProjectWeeklyStatusAi,
  orgId: string,
  userId: string,
  source: ProjectWeeklyStatusSource,
  facts: ProjectWeeklyStatusFacts,
): Promise<{ state: ProjectWeeklyStatusState; sentences: string[] }> {
  const result = (state: ProjectWeeklyStatusState, sentences: string[] = []) => ({ state, sentences });
  if (!ai.reader) return result('off');
  if (source.aiStopped) return result('paused');
  if (!source.aiAllowed) return result('forbidden');
  if (source.aiBudgetSpent) return result('budget');
  if (source.counts.totalVisible === 0) return result('empty');

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return result('busy');

  try {
    const out = await ai.reader.projectWeeklyStatus(facts);
    if (out.kind === 'none') {
      console.error(`[project-weekly-status-ai] summary refused: ${out.code}`);
      return result('refused');
    }
    return result('used', out.sentences);
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return result('budget');
    console.error('[project-weekly-status-ai] summary failed', error instanceof Error ? error.name : typeof error);
    return result('failed');
  } finally {
    ticket.release();
  }
}

export async function prepareProjectWeeklyStatus(
  ai: ProjectWeeklyStatusAi,
  orgId: string,
  userId: string,
  source: ProjectWeeklyStatusSource,
  language: 'vi' | 'en' = 'vi',
): Promise<ProjectWeeklyStatus> {
  const audience: ProjectWeeklyStatusAudience = source.audience ?? 'executive';
  const safeBudgetHealth = sanitizeContractBudgetHealth(audience, source.budgetHealth);
  const facts = buildWeeklyStatusFacts(source, language, audience, safeBudgetHealth);
  const aiOut = await generateSummary(ai, orgId, userId, source, facts);
  const bottlenecks = source.bottlenecks ?? [];
  const deterministicRaw = buildDeterministicProjectWeeklyStatus(facts).join(' ');
  const deterministicSummary = Array.from(deterministicRaw).slice(0, PROJECT_WEEKLY_STATUS_SUMMARY_MAX).join('').trim();
  return {
    ai: aiOut.state,
    audience,
    project: source.project,
    window: source.window,
    counts: source.counts,
    ...(source.columns && source.columns.length > 0 ? { columns: source.columns } : {}),
    tasks: source.tasks,
    ...(bottlenecks.length > 0 ? { bottlenecks } : {}),
    ...(source.timeThisWeek ? { timeThisWeek: source.timeThisWeek } : {}),
    ...(source.goals && source.goals.length > 0 ? { goals: source.goals } : {}),
    ...(safeBudgetHealth ? { budgetHealth: safeBudgetHealth } : {}),
    hiddenByEntityCount: source.hiddenByEntityCount,
    sentences: aiOut.sentences,
    ...(deterministicSummary ? { deterministicSummary } : {}),
    truncated: source.truncated,
  };
}
