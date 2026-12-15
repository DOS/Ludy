// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Wave 19C Slice 4 (#8918, Refs #8915):
// @Vy Schedule & Deadline Risk Helper + Deterministic AI-Off Fallback (projects.scheduleAssist).
// Reads project board data strictly through Runtime.query('projects.board') so org_id and project_visibility RLS apply,
// gates viewers/archived projects/kill-switch/budget cleanly outside transactions, and never mutates tasks.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicScheduleAssist,
  type InboxReader,
  type ProjectScheduleAssistFallbackReason,
  type ProjectScheduleAssistInput,
  type ProjectScheduleAssistMilestoneInput,
  type ProjectScheduleAssistSeatInput,
  type ProjectScheduleAssistTaskInput,
} from '@ludy/agent';
import {
  vietnamDate,
  vietnamToday,
  type ProjectBoard,
  type ProjectScheduleAssistResult,
  type ProjectSeat,
} from '@ludy/kernel-contract';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import type { DraftBudget } from './ai-draft-limit.ts';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface ProjectScheduleAi {
  reader: Partial<Pick<InboxReader, 'projectScheduleRiskAssist'>> | null;
  budget: DraftBudget;
}

export function projectScheduleAi(
  reader: ProjectScheduleAi['reader'],
  budget: DraftBudget,
): ProjectScheduleAi {
  return { reader, budget };
}

function toLocalDueDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (ISO_DATE_RE.test(trimmed)) return trimmed;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return vietnamDate(parsed);
}

function extractSeatHolderName(seat: ProjectSeat): string | null {
  if (!seat.holder) return null;
  if (seat.holder.type === 'user') return seat.holder.displayName ?? null;
  return seat.holder.name ?? null;
}

export interface PrepareProjectScheduleAssistOptions {
  today?: string | undefined;
  locale?: 'vi' | 'en' | undefined;
  aiAllowed?: boolean | undefined;
  aiStopped?: boolean | undefined;
  aiBudgetSpent?: boolean | undefined;
}

export async function prepareProjectScheduleAssist(
  ai: ProjectScheduleAi,
  orgId: string,
  userId: string,
  board: ProjectBoard,
  options: PrepareProjectScheduleAssistOptions = {},
): Promise<ProjectScheduleAssistResult> {
  const locale = options.locale ?? 'vi';
  const today = options.today ?? vietnamToday();

  const openTasks: ProjectScheduleAssistTaskInput[] = [];
  for (const task of board.tasks) {
    if (task.status === 'done' || task.status === 'cancelled') continue;
    openTasks.push({
      id: task.id,
      title: task.title,
      status: task.status,
      priority: task.priority ?? 'none',
      due: toLocalDueDate(task.due),
      startOn: toLocalDueDate(task.startOn),
      milestoneId: task.milestoneId ?? null,
      assigneePositionId: task.assigneePositionId ?? null,
      openBlockerCount: task.openBlockerCount ?? 0,
    });
  }

  const milestones: ProjectScheduleAssistMilestoneInput[] = (board.milestones ?? [])
    .filter((m) => m.status === 'open')
    .map((m) => ({
      id: m.id,
      name: m.name,
      dueOn: toLocalDueDate(m.targetOn),
    }));

  const seats: ProjectScheduleAssistSeatInput[] = board.seats.map((seat) => ({
    id: seat.id,
    title: seat.title,
    holderName: extractSeatHolderName(seat),
  }));

  const input: ProjectScheduleAssistInput = {
    locale,
    projectName: board.project.name,
    today,
    tasks: openTasks,
    milestones,
    seats,
  };

  const deterministic = buildDeterministicScheduleAssist(input);
  const fallback = (
    fallbackReason?: ProjectScheduleAssistFallbackReason,
  ): ProjectScheduleAssistResult => ({
    projectId: board.project.id,
    today,
    summary: deterministic.summary,
    counts: deterministic.counts,
    suggestions: deterministic.suggestions,
    source: 'deterministic',
    ...(fallbackReason ? { fallbackReason } : {}),
    tainted: fallbackReason === 'leak_refused',
  });

  if (deterministic.counts.totalRisks === 0) {
    return fallback();
  }

  const aiAllowed = options.aiAllowed ?? board.project.canWrite;
  if (!ai.reader?.projectScheduleRiskAssist || !aiAllowed || options.aiStopped) {
    return fallback('ai_off');
  }
  if (options.aiBudgetSpent) {
    return fallback('budget_exceeded');
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return fallback('unavailable');
  }

  try {
    const out = await ai.reader.projectScheduleRiskAssist(input);
    if (out.source === 'deterministic') {
      ticket.refund?.();
    }
    return {
      projectId: board.project.id,
      today,
      summary: out.summary,
      counts: out.counts,
      suggestions: out.suggestions,
      source: out.source,
      ...(out.fallbackReason ? { fallbackReason: out.fallbackReason } : {}),
      tainted: out.tainted,
    };
  } catch (error: unknown) {
    ticket.refund?.();
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof AiBudgetExhaustedError) {
      return fallback('budget_exceeded');
    }
    console.error(
      '[project-schedule-ai] scheduleAssist failed',
      error instanceof Error ? error.name : typeof error,
    );
    return fallback('unavailable');
  } finally {
    ticket.release();
  }
}

export async function runProjectScheduleAssist(
  deps: { runtime: Runtime; ai: ProjectScheduleAi },
  orgId: string,
  actor: UserActor,
  input: { projectId: string; today?: string | undefined; locale?: 'vi' | 'en' | undefined },
): Promise<ProjectScheduleAssistResult> {
  const board = await deps.runtime.query<ProjectBoard>(
    'projects.board',
    {
      projectId: input.projectId,
      status: ['todo', 'in_progress', 'waiting', 'in_review'],
      includeCancelled: false,
    },
    { actor, orgId },
  );

  const aiAllowed = board.project.canWrite;
  let aiStopped = false;
  let aiBudgetSpent = false;
  let resolvedToday = input.today;

  if (aiAllowed && deps.ai.reader?.projectScheduleRiskAssist) {
    const meta = await deps.runtime
      .query<{ todayVn: string; aiStopped: boolean; aiBudgetSpent: boolean }>(
        'projects.ai_meta',
        {},
        { actor, orgId },
      )
      .catch(() => ({ todayVn: vietnamToday(), aiStopped: true, aiBudgetSpent: true }));
    aiStopped = meta.aiStopped;
    aiBudgetSpent = meta.aiBudgetSpent;
    if (resolvedToday === undefined) {
      resolvedToday = meta.todayVn;
    }
  }

  return prepareProjectScheduleAssist(deps.ai, orgId, actor.userId, board, {
    ...(resolvedToday === undefined ? {} : { today: resolvedToday }),
    locale: input.locale ?? 'vi',
    aiAllowed,
    aiStopped,
    aiBudgetSpent,
  });
}
