// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Vy's transient weekly workload rebalance assist (#2602, #5462, #8568, ADR-0061).
// Enforces viewer, empty, AI-off, kill-switch, budget, and DraftBudget gates outside DB transactions,
// forwarding leave/holiday availability facts and degrading cleanly to deterministic rule-based proposals
// when AI is off, paused, out of budget, unsafe, or unavailable (while keeping human Apply confirmation).
import {
  AiBudgetExhaustedError,
  deterministicWorkloadRebalanceMoves,
  type InboxReader,
  type ProjectWorkloadRebalanceAssistFacts,
  type ProjectWorkloadRebalanceAssistValidatedMove,
} from '@ludy/agent';
import {
  vietnamHolidays,
  type ProjectWorkloadAiState,
  type ProjectWorkloadRebalanceAssistResult,
  type ProjectWorkloadRebalanceProposal,
  type ProjectWorkloadRebalanceProposalImpact,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import type { ProjectWorkloadRebalanceAssistSource } from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HUNDRED_DEC = new Decimal(100);

function computeUtilizationPctDec(estimatedMinutes: number, effectiveWeeklyMinutes: number): number {
  const est = Math.max(0, estimatedMinutes);
  if (est <= 0) return 0;
  if (effectiveWeeklyMinutes <= 0) return 100;
  return new Decimal(est)
    .mul(HUNDRED_DEC)
    .div(new Decimal(effectiveWeeklyMinutes))
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
    .toNumber();
}

/**
 * Deterministically computes server-side Before -> After utilization impact percentages using `Decimal`
 * (`ROUND_HALF_UP`), never trusting LLM prose. Evaluated against the live workload snapshot.
 */
export function computeWorkloadProposalImpact(
  membersByUserId: ReadonlyMap<string, ProjectWorkloadRebalanceAssistSourceMember>,
  task: ProjectWorkloadRebalanceAssistSourceTask,
  targetUserId: string | null,
  proposedDue: string | null,
): ProjectWorkloadRebalanceProposalImpact {
  const est = Math.max(0, task.estimatedMinutes ?? 0);
  const fromUserId = task.assigneeUserId;
  const toUserId = targetUserId ?? task.assigneeUserId;
  const fromDue = task.dueDate;
  const toDue = proposedDue ?? task.dueDate;

  const fromMember = fromUserId ? membersByUserId.get(fromUserId) : undefined;
  const fromWeek =
    fromMember && fromDue
      ? fromMember.weeks.find((w) => fromDue >= w.weekStart && fromDue <= w.weekEnd)
      : undefined;

  const toMember = toUserId ? membersByUserId.get(toUserId) : undefined;
  const toWeek =
    toMember && toDue
      ? toMember.weeks.find((w) => toDue >= w.weekStart && toDue <= w.weekEnd)
      : undefined;

  const sameMemberSameWeek =
    fromMember !== undefined &&
    toMember !== undefined &&
    fromMember.userId === toMember.userId &&
    fromWeek !== undefined &&
    toWeek !== undefined &&
    fromWeek.weekStart === toWeek.weekStart;

  if (sameMemberSameWeek) {
    const cap = fromWeek.effectiveWeeklyMinutes ?? fromMember.weeklyMinutes;
    const pct = computeUtilizationPctDec(fromWeek.estimatedMinutes, cap);
    return {
      fromMemberLabel: fromMember.label,
      toMemberLabel: null,
      fromWeekStart: fromWeek.weekStart,
      toWeekStart: null,
      fromPctBefore: pct,
      fromPctAfter: pct,
      toPctBefore: null,
      toPctAfter: null,
    };
  }

  let fromPctBefore: number | null = null;
  let fromPctAfter: number | null = null;
  if (fromMember && fromWeek) {
    const fromCap = fromWeek.effectiveWeeklyMinutes ?? fromMember.weeklyMinutes;
    fromPctBefore = computeUtilizationPctDec(fromWeek.estimatedMinutes, fromCap);
    fromPctAfter = computeUtilizationPctDec(Math.max(0, fromWeek.estimatedMinutes - est), fromCap);
  }

  let toPctBefore: number | null = null;
  let toPctAfter: number | null = null;
  if (toMember && toWeek) {
    const toCap = toWeek.effectiveWeeklyMinutes ?? toMember.weeklyMinutes;
    toPctBefore = computeUtilizationPctDec(toWeek.estimatedMinutes, toCap);
    toPctAfter = computeUtilizationPctDec(toWeek.estimatedMinutes + est, toCap);
  }

  return {
    fromMemberLabel: fromMember && fromWeek ? fromMember.label : null,
    toMemberLabel: toMember && toWeek ? toMember.label : null,
    fromWeekStart: fromMember && fromWeek ? fromWeek.weekStart : null,
    toWeekStart: toMember && toWeek ? toWeek.weekStart : null,
    fromPctBefore,
    fromPctAfter,
    toPctBefore,
    toPctAfter,
  };
}

export type ProjectWorkloadRebalanceAssistSourceMemberWeek =
  ProjectWorkloadRebalanceAssistSource['members'][number]['weeks'][number] & {
    effectiveWeeklyMinutes?: number | undefined;
    leaveDates?: readonly string[] | undefined;
  };

export type ProjectWorkloadRebalanceAssistSourceMember = Omit<
  ProjectWorkloadRebalanceAssistSource['members'][number],
  'weeks'
> & {
  weeks: ReadonlyArray<ProjectWorkloadRebalanceAssistSourceMemberWeek>;
};

export type ProjectWorkloadRebalanceAssistSourceTask =
  ProjectWorkloadRebalanceAssistSource['tasks'][number] & {
    onLeaveConflict?: boolean | undefined;
    onHolidayConflict?: boolean | undefined;
  };

export type ProjectWorkloadRebalanceAssistSourceWithAvailability = Omit<
  ProjectWorkloadRebalanceAssistSource,
  'holidayDates' | 'members' | 'tasks'
> & {
  holidayDates?: readonly string[] | undefined;
  members: ReadonlyArray<ProjectWorkloadRebalanceAssistSourceMember>;
  tasks: ReadonlyArray<ProjectWorkloadRebalanceAssistSourceTask>;
};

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

function resolveKernelHolidayDates(source: ProjectWorkloadRebalanceAssistSourceWithAvailability): string[] {
  if (source.holidayDates !== undefined) {
    return [...new Set(source.holidayDates.filter((d) => ISO_DATE_RE.test(d)))].sort();
  }
  const years = new Set<number>();
  const addYear = (date: string | null | undefined) => {
    if (date && ISO_DATE_RE.test(date)) years.add(Number(date.slice(0, 4)));
  };
  addYear(source.today);
  addYear(source.window.startDate);
  addYear(source.window.endDate);
  for (const t of source.tasks) addYear(t.dueDate);

  const dates = new Set<string>();
  for (const year of years) {
    for (const h of vietnamHolidays(year)) dates.add(h.date);
  }
  return [...dates].sort();
}

export async function prepareProjectWorkloadRebalanceAssist(
  ai: ProjectWorkloadAi,
  orgId: string,
  userId: string,
  source: ProjectWorkloadRebalanceAssistSourceWithAvailability,
  language: 'vi' | 'en' = 'vi',
): Promise<ProjectWorkloadRebalanceAssistResult> {
  if (!source.aiAllowed) return emptyResult('forbidden');
  if (source.tasks.length === 0) return emptyResult('empty');

  const holidayDates = resolveKernelHolidayDates(source);
  const holidaySet = new Set(holidayDates);
  const memberLeaveMap = new Map<string, Set<string>>();
  for (const m of source.members) {
    for (const w of m.weeks) {
      if (!w.leaveDates) continue;
      let set = memberLeaveMap.get(m.userId);
      if (!set) {
        set = new Set<string>();
        memberLeaveMap.set(m.userId, set);
      }
      for (const d of w.leaveDates) {
        if (ISO_DATE_RE.test(d)) set.add(d);
      }
    }
  }

  const facts: ProjectWorkloadRebalanceAssistFacts = {
    language,
    today: source.today,
    window: source.window,
    holidayDates,
    members: source.members.map((m) => ({
      userId: m.userId,
      label: m.label,
      weeklyMinutes: m.weeklyMinutes,
      maxActiveTasks: m.maxActiveTasks,
      overdueCount: m.overdueCount,
      weeks: m.weeks.map((w) => ({
        weekStart: w.weekStart,
        weekEnd: w.weekEnd,
        isoWeek: w.isoWeek,
        openTasks: w.openTasks,
        estimatedMinutes: w.estimatedMinutes,
        remainingMinutes: w.remainingMinutes,
        overloaded: w.overloaded,
        ...(w.effectiveWeeklyMinutes === undefined ? {} : { effectiveWeeklyMinutes: w.effectiveWeeklyMinutes }),
        ...(w.leaveDates === undefined ? {} : { leaveDates: w.leaveDates }),
      })),
    })),
    seats: source.seats,
    tasks: source.tasks.map((t) => {
      const onHolidayConflict =
        t.onHolidayConflict ?? (t.dueDate !== null && holidaySet.has(t.dueDate) ? true : undefined);
      const onLeaveConflict =
        t.onLeaveConflict ??
        (t.dueDate !== null && t.assigneeUserId !== null && memberLeaveMap.get(t.assigneeUserId)?.has(t.dueDate)
          ? true
          : undefined);
      return {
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
        ...(onLeaveConflict === undefined ? {} : { onLeaveConflict }),
        ...(onHolidayConflict === undefined ? {} : { onHolidayConflict }),
      };
    }),
  };

  const taskById = new Map(source.tasks.map((t) => [t.taskId, t]));
  const seatById = new Map(source.seats.map((s) => [s.positionId, s]));
  const memberByUserId = new Map(source.members.map((m) => [m.userId, m]));

  const buildProposals = (
    moves: readonly ProjectWorkloadRebalanceAssistValidatedMove[],
    proposalSource: 'ai' | 'deterministic',
  ): ProjectWorkloadRebalanceProposal[] => {
    const proposals: ProjectWorkloadRebalanceProposal[] = [];
    for (const move of moves) {
      const task = taskById.get(move.taskId);
      if (!task) continue;
      const targetSeat = move.targetAssigneePositionId ? seatById.get(move.targetAssigneePositionId) : undefined;
      if (move.targetAssigneePositionId && !targetSeat) continue;

      const resolvesHolidayConflict = Boolean(
        task.onHolidayConflict || (task.dueDate !== null && holidaySet.has(task.dueDate)),
      );
      const resolvesLeaveConflict = Boolean(
        task.onLeaveConflict ||
          (task.dueDate !== null &&
            task.assigneeUserId !== null &&
            memberLeaveMap.get(task.assigneeUserId)?.has(task.dueDate)),
      );
      const impact = computeWorkloadProposalImpact(
        memberByUserId,
        task,
        targetSeat ? targetSeat.userId : null,
        move.proposedDue,
      );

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
        source: proposalSource,
        impact,
        ...(resolvesLeaveConflict ? { resolvesLeaveConflict: true } : {}),
        ...(resolvesHolidayConflict ? { resolvesHolidayConflict: true } : {}),
      });
    }
    return proposals;
  };

  const deterministicFallback = (aiState: ProjectWorkloadAiState): ProjectWorkloadRebalanceAssistResult => ({
    ai: aiState,
    proposals: buildProposals(deterministicWorkloadRebalanceMoves(facts), 'deterministic'),
  });

  if (!ai.reader?.projectWorkloadRebalanceAssist) return deterministicFallback('off');
  if (source.aiStopped) return deterministicFallback('paused');
  if (source.aiBudgetSpent) return deterministicFallback('budget');

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return emptyResult('busy');

  try {
    const out = await ai.reader.projectWorkloadRebalanceAssist(facts);
    if (out.kind === 'none') {
      console.error(`[project-workload-ai] rebalance assist refused: ${out.code}`);
      // Keep UNKNOWN_ID strictly fail-closed so unauthorized/hallucinated task or seat probes never receive proposals.
      if (out.code === 'UNKNOWN_ID') {
        return emptyResult('refused');
      }
      return deterministicFallback(out.code === 'EMPTY' ? 'empty' : 'refused');
    }

    const proposals = buildProposals(out.moves, 'ai');
    if (proposals.length === 0) {
      return deterministicFallback('empty');
    }
    return {
      ai: 'used',
      proposals,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) {
      ticket.refund?.();
      return deterministicFallback('budget');
    }
    console.error('[project-workload-ai] rebalance assist failed', error instanceof Error ? error.name : typeof error);
    return deterministicFallback('failed');
  } finally {
    ticket.release();
  }
}
