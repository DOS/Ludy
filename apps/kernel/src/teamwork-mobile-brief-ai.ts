// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestrator for Wave 31A Slice 3 (#10137): Metered @Vy Mobile Daily Brief for Teamwork.
// Aggregates strictly caller-scoped facts from notes.my_work (titles & due groups only; NEVER private note bodies)
// and projects.today (PII-free manager-gated counts; strips financial amounts/retainer fees and preserves zero
// private-project oracle). Enforces viewer denial, empty short-circuit, kill switch, monthly AI budget, and per-user
// DraftBudget outside any DB transaction, runs metered Vy brief generation (projects.mobile_daily_brief) under
// withAiScope, and degrades cleanly to the 100% deterministic VI/EN brief. Strictly read-only: zero DB writes.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  TEAMWORK_MOBILE_BRIEF_PRIORITIES_MAX,
  TEAMWORK_MOBILE_BRIEF_RISKS_MAX,
  buildDeterministicTeamworkMobileBrief,
  makeTeamworkMobileBriefPriorityItem,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type TeamworkMobileDailyBriefInput as AgentBriefInput,
} from '@ludy/agent';
import type { MemberRole } from '@ludy/db';
import {
  zonedDate,
  type MyWork,
  type TeamworkMobileDailyBriefCounts,
  type TeamworkMobileDailyBriefDueGroup,
  type TeamworkMobileDailyBriefPriorityItem,
  type TeamworkMobileDailyBriefResult,
  type TeamworkMobileDailyBriefRiskBadge,
  type TeamworkMobileDailyBriefRiskKind,
  type TeamworkMobileDailyBriefState,
  type TodayItem,
} from '@ludy/kernel-contract';
import type { DraftBudget } from './ai-draft-limit.ts';

const TITLE_MAX = 120;

export interface TeamworkMobileDailyBriefSource {
  asOfDate: string;
  timeZone: string;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  notesAvailable: boolean;
  truncated: boolean;
  counts: TeamworkMobileDailyBriefCounts;
  topPriorities: TeamworkMobileDailyBriefPriorityItem[];
  riskBadges: TeamworkMobileDailyBriefRiskBadge[];
}

export interface BuildTeamworkMobileDailyBriefSourceInput {
  asOfDate: string;
  timeZone: string;
  role: MemberRole | null;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  myWork: MyWork | null;
  todayItems: readonly TodayItem[];
  notesAvailable: boolean;
}

const DUE_GROUP_ORDER: Record<TeamworkMobileDailyBriefDueGroup, number> = {
  overdue: 0,
  today: 1,
  next7: 2,
  later: 3,
  none: 4,
};

function sanitizeShortTitle(raw: string): string {
  const collapsed = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (collapsed.length <= TITLE_MAX) return collapsed;
  return `${collapsed.slice(0, TITLE_MAX - 1)}...`;
}

function isoDateFromDue(due: string | null | undefined, timeZone: string): string | null {
  if (!due) return null;
  const trimmed = due.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.includes('T')) {
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms)) {
      return zonedDate(timeZone, ms);
    }
  }
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  return match ? match[1]! : null;
}

function normalizeDueGroup(group: string | null | undefined, overdue: boolean): TeamworkMobileDailyBriefDueGroup {
  if (overdue || group === 'overdue') return 'overdue';
  if (group === 'today' || group === 'next7' || group === 'later' || group === 'none') return group;
  return 'none';
}

function classifyTodayRiskKind(itemId: string): TeamworkMobileDailyBriefRiskKind | null {
  if (itemId.startsWith('overdue:')) return 'overdue_work';
  if (itemId.startsWith('bottleneck:')) return 'bottleneck';
  if (itemId.startsWith('waiting:')) return 'waiting_stuck';
  if (itemId.startsWith('vacant:')) return 'vacant_seat';
  if (itemId.startsWith('margin-negative:') || itemId.startsWith('cost-over:') || itemId.startsWith('cost-warn:')) {
    return 'cost_margin_alert';
  }
  if (itemId.startsWith('budget-over:') || itemId.startsWith('budget-warn:')) return 'budget_alert';
  if (
    itemId === 'retainer-hours-cap-over' ||
    itemId === 'retainer-hours-cap-warning' ||
    itemId === 'retainer-renewal-due'
  ) {
    return 'retainer_alert';
  }
  if (itemId === 'milestone-billing-overdue' || itemId === 'milestone-pending-acceptance') {
    return 'milestone_billing';
  }
  if (itemId.startsWith('okr-slip:')) return 'okr_slip';
  return null;
}

/**
 * Pure aggregation of caller-scoped My Work and projects.today items into bounded brief facts.
 * Never touches private note bodies, strips all money/fee fields from Today flags, and yields empty facts for viewers.
 */
export function buildTeamworkMobileDailyBriefSource(
  input: BuildTeamworkMobileDailyBriefSourceInput,
): TeamworkMobileDailyBriefSource {
  const aiAllowed = input.aiAllowed && input.role !== null && input.role !== 'viewer';

  // Viewers receive empty counts/priorities/risks and deterministic forbidden fallback (zero AI spend, zero data oracle).
  if (!aiAllowed) {
    return {
      asOfDate: input.asOfDate,
      timeZone: input.timeZone,
      aiAllowed: false,
      aiStopped: false,
      aiBudgetSpent: false,
      notesAvailable: false,
      truncated: false,
      counts: {
        overdueCount: 0,
        todayCount: 0,
        next7Count: 0,
        openTodoCount: 0,
        openTaskCount: 0,
        riskAlertCount: 0,
        blockingAlertCount: 0,
      },
      topPriorities: [],
      riskBadges: [],
    };
  }

  let overdueCount = 0;
  let todayCount = 0;
  let next7Count = 0;
  const openTodoCount = input.myWork?.todos.length ?? 0;
  const openTaskCount = input.myWork?.tasks.length ?? 0;

  interface CandidatePriority {
    groupOrder: number;
    priorityRank: number;
    dueKey: string;
    item: TeamworkMobileDailyBriefPriorityItem;
  }

  const candidates: CandidatePriority[] = [];

  for (const todo of input.myWork?.todos ?? []) {
    const dueGroup = normalizeDueGroup(todo.group, todo.overdue);
    if (dueGroup === 'overdue') overdueCount += 1;
    else if (dueGroup === 'today') todayCount += 1;
    else if (dueGroup === 'next7') next7Count += 1;
    const dueOn = isoDateFromDue(todo.dueOn, input.timeZone);
    candidates.push({
      groupOrder: DUE_GROUP_ORDER[dueGroup],
      priorityRank: todo.priority ?? 4,
      dueKey: dueOn ?? '9999-12-31',
      item: makeTeamworkMobileBriefPriorityItem({
        id: todo.id,
        kind: 'todo',
        title: sanitizeShortTitle(todo.title),
        dueGroup,
        overdue: dueGroup === 'overdue',
        dueOn,
        projectName: null,
      }),
    });
  }

  for (const task of input.myWork?.tasks ?? []) {
    const dueGroup = normalizeDueGroup(task.group, task.overdue);
    if (dueGroup === 'overdue') overdueCount += 1;
    else if (dueGroup === 'today') todayCount += 1;
    else if (dueGroup === 'next7') next7Count += 1;
    const dueOn = isoDateFromDue(task.due, input.timeZone);
    candidates.push({
      groupOrder: DUE_GROUP_ORDER[dueGroup],
      priorityRank: 2,
      dueKey: dueOn ?? '9999-12-31',
      item: makeTeamworkMobileBriefPriorityItem({
        id: task.id,
        kind: 'task',
        title: sanitizeShortTitle(task.title),
        dueGroup,
        overdue: dueGroup === 'overdue',
        dueOn,
        projectName: task.project?.name ? sanitizeShortTitle(task.project.name) : null,
      }),
    });
  }

  candidates.sort(
    (a, b) =>
      a.groupOrder - b.groupOrder ||
      a.priorityRank - b.priorityRank ||
      (a.dueKey < b.dueKey ? -1 : a.dueKey > b.dueKey ? 1 : 0) ||
      (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0),
  );

  const topPriorities = candidates
    .slice(0, TEAMWORK_MOBILE_BRIEF_PRIORITIES_MAX)
    .map((entry) => entry.item);

  // Aggregate PII-free, manager-gated risk badges from projects.today (strictly counts & severities; zero fees/amounts).
  const badgeMap = new Map<TeamworkMobileDailyBriefRiskKind, TeamworkMobileDailyBriefRiskBadge>();
  let riskAlertCount = 0;
  let blockingAlertCount = 0;
  let todayTruncated = false;

  for (const item of input.todayItems) {
    if (item.id === 'more') {
      todayTruncated = true;
      continue;
    }
    const kind = classifyTodayRiskKind(item.id);
    if (!kind) continue;
    const count = typeof item.count === 'number' && Number.isInteger(item.count) && item.count > 0 ? item.count : 1;
    const severity: 'warn' | 'block' = item.severity === 'block' ? 'block' : 'warn';
    riskAlertCount += count;
    if (severity === 'block') {
      blockingAlertCount += count;
    }
    const existing = badgeMap.get(kind);
    if (existing) {
      existing.count += count;
      if (severity === 'block') existing.severity = 'block';
    } else {
      badgeMap.set(kind, { kind, severity, count });
    }
  }

  const riskBadges = [...badgeMap.values()]
    .sort(
      (a, b) =>
        (a.severity === b.severity ? 0 : a.severity === 'block' ? -1 : 1) ||
        b.count - a.count ||
        (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0),
    )
    .slice(0, TEAMWORK_MOBILE_BRIEF_RISKS_MAX);

  return {
    asOfDate: input.asOfDate,
    timeZone: input.timeZone,
    aiAllowed: true,
    aiStopped: input.aiStopped,
    aiBudgetSpent: input.aiBudgetSpent,
    notesAvailable: input.notesAvailable,
    truncated: Boolean(input.myWork?.tasksTruncated) || todayTruncated,
    counts: {
      overdueCount,
      todayCount,
      next7Count,
      openTodoCount,
      openTaskCount,
      riskAlertCount,
      blockingAlertCount,
    },
    topPriorities,
    riskBadges,
  };
}

export interface TeamworkMobileDailyBriefAi {
  reader: Partial<Pick<InboxReader, 'teamworkMobileDailyBrief'>> | null;
  budget: DraftBudget;
}

export function teamworkMobileDailyBriefAi(
  reader: TeamworkMobileDailyBriefAi['reader'],
  budget: DraftBudget,
): TeamworkMobileDailyBriefAi {
  return { reader, budget };
}

export interface PrepareTeamworkMobileDailyBriefOptions {
  meter?: AiMeter | null | undefined;
}

export async function prepareTeamworkMobileDailyBrief(
  ai: TeamworkMobileDailyBriefAi,
  orgId: string,
  userId: string,
  source: TeamworkMobileDailyBriefSource,
  language: 'vi' | 'en' = 'vi',
  options?: PrepareTeamworkMobileDailyBriefOptions,
): Promise<TeamworkMobileDailyBriefResult> {
  const input: AgentBriefInput = {
    language,
    asOfDate: source.asOfDate,
    timeZone: source.timeZone,
    counts: source.counts,
    topPriorities: source.topPriorities,
    riskBadges: source.riskBadges,
  };

  const deterministicFallback = (
    aiState: TeamworkMobileDailyBriefState,
  ): TeamworkMobileDailyBriefResult => {
    const det = buildDeterministicTeamworkMobileBrief(input);
    return {
      asOfDate: source.asOfDate,
      timeZone: source.timeZone,
      language,
      aiState,
      source: 'deterministic',
      tainted: false,
      title: det.title,
      bullets: det.bullets,
      markdown: det.markdown,
      counts: source.counts,
      topPriorities: source.topPriorities,
      riskBadges: source.riskBadges,
      notesAvailable: source.notesAvailable,
      truncated: source.truncated,
    };
  };

  // Viewers receive deterministic fallback only and are never allowed to spend AI budget.
  if (!source.aiAllowed) {
    return deterministicFallback('forbidden');
  }
  const isEmpty =
    source.counts.overdueCount === 0 &&
    source.counts.todayCount === 0 &&
    source.counts.next7Count === 0 &&
    source.counts.openTodoCount === 0 &&
    source.counts.openTaskCount === 0 &&
    source.counts.riskAlertCount === 0 &&
    source.topPriorities.length === 0 &&
    source.riskBadges.length === 0;
  if (isEmpty) {
    return deterministicFallback('empty');
  }
  if (!ai.reader?.teamworkMobileDailyBrief) {
    return deterministicFallback('off');
  }
  if (source.aiStopped) {
    return deterministicFallback('paused');
  }
  if (source.aiBudgetSpent) {
    return deterministicFallback('budget');
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return deterministicFallback('busy');
  }

  const runReader = () => ai.reader!.teamworkMobileDailyBrief!(input);

  try {
    const out = options?.meter
      ? await withAiScope({ orgId, meter: options.meter }, runReader)
      : await runReader();

    if (out.source === 'deterministic') {
      if (
        out.fallbackReason === 'budget' ||
        out.fallbackReason === 'off' ||
        out.fallbackReason === 'empty'
      ) {
        ticket.refund?.();
      }
      const mappedState: TeamworkMobileDailyBriefState =
        out.fallbackReason === 'budget'
          ? 'budget'
          : out.fallbackReason === 'off'
            ? 'off'
            : out.fallbackReason === 'empty'
              ? 'empty'
              : 'unavailable';
      return {
        asOfDate: source.asOfDate,
        timeZone: source.timeZone,
        language,
        aiState: mappedState,
        source: 'deterministic',
        tainted: false,
        title: out.title,
        bullets: out.bullets,
        markdown: out.markdown,
        counts: source.counts,
        topPriorities: source.topPriorities,
        riskBadges: source.riskBadges,
        notesAvailable: source.notesAvailable,
        truncated: source.truncated,
      };
    }

    return {
      asOfDate: source.asOfDate,
      timeZone: source.timeZone,
      language,
      aiState: 'used',
      source: 'ai',
      tainted: true,
      title: out.title,
      bullets: out.bullets,
      markdown: out.markdown,
      counts: source.counts,
      topPriorities: source.topPriorities,
      riskBadges: source.riskBadges,
      notesAvailable: source.notesAvailable,
      truncated: source.truncated,
    };
  } catch (error: unknown) {
    ticket.refund?.();
    if (error instanceof AiMeterMissingError) {
      throw error;
    }
    if (error instanceof AiBudgetExhaustedError) {
      return deterministicFallback('budget');
    }
    console.error(
      '[teamwork-mobile-brief-ai] mobile daily brief failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('unavailable');
  } finally {
    ticket.release();
  }
}
