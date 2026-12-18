// SPDX-License-Identifier: AGPL-3.0-only
// What needs the member in Projects today, for Home's "Hôm nay cần bạn" (#2596, docs/plan/projects.md §5.1).
// One read, projects.today: no write, no model call, and only what the caller can open, since every table it
// reads keeps its tenant and legal-entity scope policy in PostgreSQL.
//
// Titles are message keys with numeric params only (today.items.projects.*), never rendered prose and never any
// free text (no task title, project name or person's name), so nothing a user wrote reaches Vy's Home prompt.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  PROJECT_WORKLOAD_DEFAULT_MAX_ACTIVE_TASKS,
  PROJECT_WORKLOAD_DEFAULT_WEEKLY_MINUTES,
  PROJECT_WORKLOAD_TASKS_LIMIT,
  TODAY_ITEMS_MAX,
  vietnamToday,
  zTodayItems,
  type HrWorkloadApprovedLeave,
  type ProjectBillingMode,
  type ProjectBudgetCurrency,
  type ProjectHealthStatus,
  type ProjectMilestoneBillingStatus,
  type ProjectMilestoneStatus,
  type ProjectWorkloadHoliday,
  type TodayItem,
  type TodayTitle,
} from '@ludy/kernel-contract';
import {
  Decimal,
  computeProjectBudgetSummaryFromTotals,
  computeProjectMarginSummaryFromTotals,
  effectiveProjectBudgetBurnFloorInt,
  money,
} from '@ludy/l10n-vn';
import { defineQuery } from '@ludy/kernel-runtime';
import { fetchHrOkrAlignment, hrModuleAvailable } from './okr-bridge.ts';
import { addLocalDays } from './recurring.ts';
import { canManageProject } from './shared.ts';
import {
  computeMemberWeekAvailability,
  computeOverloadState,
  computeWorkloadUtilizationPct,
  fetchHrWorkloadAvailability,
  isoWeekStart,
  listVietnamHolidaysInWindow,
} from './workload.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

const DAY_MS = 86_400_000;
const PROJECT_TODAY_ROW_LIMIT = 500;
const PROJECT_TODAY_BUDGET_LIMIT = 200;
const PROJECT_TODAY_OKR_LIMIT = 200;
const PROJECT_TODAY_MILESTONE_BILLING_LIMIT = 500;
const PROJECT_TODAY_WORKLOAD_CAPACITY_LIMIT = 500;
const WORKLOAD_LEAVE_CONFLICT_HORIZON_DAYS = 14;
const ACCEPTED_UNBILLED_STALE_DAYS = 7;
const TODAY_AMOUNT_RE = /^-?\d{1,16}(\.\d{1,8})?$/;
export const STUCK_WAITING_DAYS = 3;

export interface ProjectTodayMilestoneBillingRow {
  milestoneId: string;
  projectId: string;
  ownerUserId: string | null;
  status: ProjectMilestoneStatus;
  billableAmount: string;
  billingCurrency: ProjectBudgetCurrency;
  billingStatus: ProjectMilestoneBillingStatus;
  billingDueOn: string | null;
  acceptedAt: Date | string | null;
  billedAmount: string | null;
  collectedAmount: string | null;
  taskCount: number;
  doneTaskCount: number;
}

export interface ProjectTodayOkrSlipRow {
  projectId: string;
  ownerUserId: string | null;
  hrOkrObjectiveId: string;
  healthStatus: ProjectHealthStatus | null;
  targetOn: string | null;
  overdueTasks: number;
  slippingMilestones: number;
  billingMode: ProjectBillingMode | null;
  budgetAmount: string | null;
  budgetCurrency: ProjectBudgetCurrency;
  budgetHours: string | null;
  billableMinutes: number;
  spentAmount: string;
}

export interface ProjectTodayBudgetRow {
  projectId: string;
  ownerUserId: string | null;
  billingMode: ProjectBillingMode | null;
  budgetAmount: string | null;
  budgetCurrency: ProjectBudgetCurrency;
  budgetHours: string | null;
  billableMinutes: number;
  spentAmount: string;
  defaultHourlyCostRate?: string | null | undefined;
  laborMinutesTotal?: number | undefined;
  laborCostAmount?: string | undefined;
  expenseTotalAmount?: string | undefined;
  expenseCount?: number | undefined;
  hasExplicitCostRate?: boolean | undefined;
}

export interface ProjectTodayWorkloadTaskRow {
  taskId: string;
  assigneeUserId: string;
  dueDate: string;
  estimatedMinutes: number | null;
}

export interface ProjectTodayWorkloadCapacityRow {
  userId: string;
  weeklyMinutes: number;
  maxActiveTasks: number | null;
}

export interface ProjectTodayWorkloadContext {
  tasks: readonly ProjectTodayWorkloadTaskRow[];
  capacities?: readonly ProjectTodayWorkloadCapacityRow[] | undefined;
  holidays?: readonly ProjectWorkloadHoliday[] | undefined;
  leaves?: readonly HrWorkloadApprovedLeave[] | undefined;
  leaveScope?: 'org' | 'self_only' | null | undefined;
}

export interface ProjectTodayRow {
  taskId: string;
  projectId: string;
  ownerUserId: string | null;
  status: string;
  due: Date | string | null;
  updatedAt: Date | string;
  createdAt: Date | string;
  assigneePositionId: string | null;
  holderUserId: string | null;
  holderAgentId: string | null;
  positionStatus: string | null;
  blockedCount?: number;
}

interface PrioritizedItem {
  priority: number;
  sortMs: number;
  dedupeKey: string;
  taskId: string;
  projectId: string;
  item: TodayItem;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function overdueTitle(isMine: boolean, overdueDays: number): TodayTitle {
  if (isMine) {
    return overdueDays >= 1
      ? { key: 'projects.taskOverdueDays', params: { days: overdueDays } }
      : { key: 'projects.taskOverdue', params: {} };
  }
  return overdueDays >= 1
    ? { key: 'projects.ownerTaskOverdueDays', params: { days: overdueDays } }
    : { key: 'projects.ownerTaskOverdue', params: {} };
}

/**
 * Pure projection of visible active-project open task rows into Home TodayItems for one actor.
 * Each task emits at most one item for its highest-urgency signal (overdue -> bottleneck blocker -> waiting stuck -> vacant seat -> due today).
 * Viewers cannot manage projects or update task state, so they receive no actionable items.
 */
export function projectsTodayItemsOf(
  rows: readonly ProjectTodayRow[],
  options: {
    userId: string;
    role: MemberRole | null;
    now: Date;
    totalCount?: number | undefined;
    budgetRows?: readonly ProjectTodayBudgetRow[] | undefined;
    okrSlipRows?: readonly ProjectTodayOkrSlipRow[] | undefined;
    milestoneBillingRows?: readonly ProjectTodayMilestoneBillingRow[] | undefined;
    workload?: ProjectTodayWorkloadContext | undefined;
  },
): TodayItem[] {
  const { userId, role, now } = options;
  if (role === null || role === 'viewer') return [];
  const isOwner = role === 'owner';
  const nowMs = now.getTime();
  const todayVn = vietnamToday(now);
  const stuckCutoffMs = nowMs - STUCK_WAITING_DAYS * DAY_MS;

  const prioritized: PrioritizedItem[] = [];

  for (const budgetRow of options.budgetRows ?? []) {
    if (!canManageProject(role, userId, budgetRow.ownerUserId)) continue;
    const href = `/projects/${budgetRow.projectId}?view=time`;

    // Manager-only internal cost & gross-margin alerts (Wave 25 Slice 2, #9541).
    if (budgetRow.budgetAmount !== null) {
      const marginSummary = computeProjectMarginSummaryFromTotals(
        {
          budgetAmount: budgetRow.budgetAmount,
          budgetCurrency: budgetRow.budgetCurrency,
          defaultHourlyCostRate: budgetRow.defaultHourlyCostRate ?? null,
        },
        {
          laborMinutesTotal: budgetRow.laborMinutesTotal ?? 0,
          laborCostAmount: budgetRow.laborCostAmount ?? '0',
          expenseTotalAmount: budgetRow.expenseTotalAmount ?? '0',
          expenseCount: budgetRow.expenseCount ?? 0,
          hasExplicitCostRate: budgetRow.hasExplicitCostRate ?? false,
        },
      );
      if (marginSummary.hasCostData && marginSummary.budgetAmount !== null) {
        const budgetDec = money(marginSummary.budgetAmount);
        if (budgetDec.greaterThan(0)) {
          const rawPctFloor = money(marginSummary.totalActualCostAmount)
            .mul(100)
            .div(budgetDec)
            .floor()
            .toNumber();
          const costBurnPctInt =
            marginSummary.costAlertTier === 'warning_80'
              ? Math.min(99, Math.max(80, rawPctFloor))
              : Math.max(100, rawPctFloor);
          const includeCostMoney = TODAY_AMOUNT_RE.test(marginSummary.totalActualCostAmount);
          if (marginSummary.marginStatus === 'negative') {
            prioritized.push({
              priority: -2,
              sortMs: -costBurnPctInt,
              dedupeKey: `budget:${budgetRow.projectId}`,
              taskId: '',
              projectId: budgetRow.projectId,
              item: {
                kind: 'flag',
                app: 'projects',
                id: `margin-negative:${budgetRow.projectId}`,
                title: { key: 'projects.marginNegative', params: { pct: costBurnPctInt } },
                severity: 'block',
                ...(includeCostMoney ? { amount: marginSummary.totalActualCostAmount, currency: marginSummary.currency } : {}),
                href,
              },
            });
          } else if (marginSummary.costAlertTier === 'over_100') {
            prioritized.push({
              priority: -1,
              sortMs: -costBurnPctInt,
              dedupeKey: `budget:${budgetRow.projectId}`,
              taskId: '',
              projectId: budgetRow.projectId,
              item: {
                kind: 'flag',
                app: 'projects',
                id: `cost-over:${budgetRow.projectId}`,
                title: { key: 'projects.costBudgetExceeded', params: { pct: costBurnPctInt } },
                severity: 'block',
                ...(includeCostMoney ? { amount: marginSummary.totalActualCostAmount, currency: marginSummary.currency } : {}),
                href,
              },
            });
          } else if (marginSummary.costAlertTier === 'warning_80') {
            prioritized.push({
              priority: 1,
              sortMs: -costBurnPctInt,
              dedupeKey: `budget:${budgetRow.projectId}`,
              taskId: '',
              projectId: budgetRow.projectId,
              item: {
                kind: 'flag',
                app: 'projects',
                id: `cost-warn:${budgetRow.projectId}`,
                title: { key: 'projects.costBudgetWarning', params: { pct: costBurnPctInt } },
                severity: 'warn',
                ...(includeCostMoney ? { amount: marginSummary.totalActualCostAmount, currency: marginSummary.currency } : {}),
                href,
              },
            });
          }
        }
      }
    }

    const summary = computeProjectBudgetSummaryFromTotals(
      {
        billingMode: budgetRow.billingMode,
        budgetAmount: budgetRow.budgetAmount,
        budgetCurrency: budgetRow.budgetCurrency,
        budgetHours: budgetRow.budgetHours,
      },
      {
        billableMinutes: budgetRow.billableMinutes,
        spentAmount: budgetRow.spentAmount,
      },
    );
    if (summary.status !== 'warning_80' && summary.status !== 'over_100') continue;
    const pct = effectiveProjectBudgetBurnFloorInt(summary);
    if (pct === null) continue;
    const includeMoney = summary.budgetAmount !== null && TODAY_AMOUNT_RE.test(summary.spentAmount);
    if (summary.status === 'over_100') {
      prioritized.push({
        priority: -1,
        sortMs: -pct,
        dedupeKey: `budget:${budgetRow.projectId}`,
        taskId: '',
        projectId: budgetRow.projectId,
        item: {
          kind: 'flag',
          app: 'projects',
          id: `budget-over:${budgetRow.projectId}`,
          title: { key: 'projects.budgetExceeded', params: { pct } },
          severity: 'block',
          ...(includeMoney ? { amount: summary.spentAmount, currency: summary.currency } : {}),
          href,
        },
      });
    } else {
      prioritized.push({
        priority: 1,
        sortMs: -pct,
        dedupeKey: `budget:${budgetRow.projectId}`,
        taskId: '',
        projectId: budgetRow.projectId,
        item: {
          kind: 'flag',
          app: 'projects',
          id: `budget-warn:${budgetRow.projectId}`,
          title: { key: 'projects.budgetWarning', params: { pct } },
          severity: 'warn',
          ...(includeMoney ? { amount: summary.spentAmount, currency: summary.currency } : {}),
          href,
        },
      });
    }
  }

  // Deterministic 0-LLM Company OKR slipping-project alerts for managers/project owners (Wave 27 Slice 3, #9638).
  // Carries objective UUID in id/href and numeric slipping count only (zero project or OKR text).
  const slippingProjectsByOkr = new Map<string, Set<string>>();
  for (const okrRow of options.okrSlipRows ?? []) {
    if (!canManageProject(role, userId, okrRow.ownerUserId)) continue;
    const budgetSummary = computeProjectBudgetSummaryFromTotals(
      {
        billingMode: okrRow.billingMode,
        budgetAmount: okrRow.budgetAmount,
        budgetCurrency: okrRow.budgetCurrency,
        budgetHours: okrRow.budgetHours,
      },
      {
        billableMinutes: okrRow.billableMinutes,
        spentAmount: okrRow.spentAmount,
      },
    );
    const isSlipping =
      okrRow.healthStatus === 'at_risk' ||
      okrRow.healthStatus === 'off_track' ||
      okrRow.overdueTasks > 0 ||
      okrRow.slippingMilestones > 0 ||
      budgetSummary.status === 'warning_80' ||
      budgetSummary.status === 'over_100' ||
      (okrRow.targetOn !== null && okrRow.targetOn < todayVn);
    if (!isSlipping) continue;
    const set = slippingProjectsByOkr.get(okrRow.hrOkrObjectiveId) ?? new Set<string>();
    set.add(okrRow.projectId);
    slippingProjectsByOkr.set(okrRow.hrOkrObjectiveId, set);
  }
  for (const [objectiveId, projectIds] of slippingProjectsByOkr) {
    const count = projectIds.size;
    if (count <= 0) continue;
    prioritized.push({
      priority: 1,
      sortMs: -count,
      dedupeKey: `okr-slip:${objectiveId}`,
      taskId: '',
      projectId: objectiveId,
      item: {
        kind: 'flag',
        app: 'projects',
        id: `okr-slip:${objectiveId}`,
        title: { key: 'projects.okrSlippingProjects', params: { count } },
        count,
        severity: 'warn',
        href: `/projects?view=portfolio&okr=${encodeURIComponent(objectiveId)}`,
      },
    });
  }

  // Deterministic 0-LLM PII-free Milestone Cash-Gap alerts for managers/project owners (Wave 28A Slice 3, #9734).
  // Emits counts and single-currency money totals only (never mixes VND/USD/EUR, zero project/milestone free text).
  const acceptedStaleCutoffMs = nowMs - ACCEPTED_UNBILLED_STALE_DAYS * DAY_MS;
  let pendingAcceptanceCount = 0;
  const pendingAcceptanceCurrencies = new Set<ProjectBudgetCurrency>();
  let pendingAcceptanceTotalDec = money('0');
  let billingOverdueCount = 0;
  const billingOverdueCurrencies = new Set<ProjectBudgetCurrency>();
  let billingOverdueTotalDec = money('0');

  for (const msRow of options.milestoneBillingRows ?? []) {
    if (!canManageProject(role, userId, msRow.ownerUserId)) continue;
    if (msRow.status === 'archived') continue;
    const billableDec = money(msRow.billableAmount);
    if (!billableDec.isFinite() || billableDec.lessThanOrEqualTo(0)) continue;

    const isPendingAcceptance =
      (msRow.status === 'completed' || (msRow.taskCount > 0 && msRow.doneTaskCount === msRow.taskCount)) &&
      (msRow.billingStatus === 'none' || msRow.billingStatus === 'ready_for_acceptance');
    if (isPendingAcceptance) {
      pendingAcceptanceCount += 1;
      pendingAcceptanceCurrencies.add(msRow.billingCurrency);
      pendingAcceptanceTotalDec = pendingAcceptanceTotalDec.plus(billableDec);
    }

    const isDueOverdue =
      msRow.billingDueOn !== null && msRow.billingDueOn < todayVn && msRow.billingStatus !== 'collected';
    const acceptedMs = msRow.acceptedAt !== null ? toDate(msRow.acceptedAt).getTime() : null;
    const isAcceptedStale =
      msRow.billingStatus === 'accepted' &&
      acceptedMs !== null &&
      !Number.isNaN(acceptedMs) &&
      acceptedMs < acceptedStaleCutoffMs;
    if (isDueOverdue || isAcceptedStale) {
      const collectedDec = msRow.collectedAmount !== null ? money(msRow.collectedAmount) : money('0');
      const targetDec =
        (msRow.billingStatus === 'invoiced' || msRow.billingStatus === 'partially_collected') &&
        msRow.billedAmount !== null
          ? money(msRow.billedAmount)
          : billableDec;
      const remainingDec = targetDec.greaterThan(collectedDec) ? targetDec.minus(collectedDec) : money('0');
      billingOverdueCount += 1;
      billingOverdueCurrencies.add(msRow.billingCurrency);
      billingOverdueTotalDec = billingOverdueTotalDec.plus(remainingDec);
    }
  }

  if (billingOverdueCount > 0) {
    const singleCurrency =
      billingOverdueCurrencies.size === 1 ? ([...billingOverdueCurrencies][0] ?? null) : null;
    const formattedTotal = billingOverdueTotalDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
    const includeMoney =
      singleCurrency !== null && billingOverdueTotalDec.greaterThan(0) && TODAY_AMOUNT_RE.test(formattedTotal);
    prioritized.push({
      priority: 0,
      sortMs: -billingOverdueCount,
      dedupeKey: 'milestone-billing-overdue',
      taskId: '',
      projectId: '',
      item: {
        kind: 'flag',
        app: 'projects',
        id: 'milestone-billing-overdue',
        title: { key: 'projects.milestoneBillingOverdue', params: { count: billingOverdueCount } },
        count: billingOverdueCount,
        severity: 'warn',
        ...(includeMoney ? { amount: formattedTotal, currency: singleCurrency } : {}),
        href: '/projects?view=portfolio',
      },
    });
  }

  if (pendingAcceptanceCount > 0) {
    const singleCurrency =
      pendingAcceptanceCurrencies.size === 1 ? ([...pendingAcceptanceCurrencies][0] ?? null) : null;
    const formattedTotal = pendingAcceptanceTotalDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
    const includeMoney =
      singleCurrency !== null && pendingAcceptanceTotalDec.greaterThan(0) && TODAY_AMOUNT_RE.test(formattedTotal);
    prioritized.push({
      priority: 1,
      sortMs: -pendingAcceptanceCount,
      dedupeKey: 'milestone-pending-acceptance',
      taskId: '',
      projectId: '',
      item: {
        kind: 'flag',
        app: 'projects',
        id: 'milestone-pending-acceptance',
        title: { key: 'projects.milestonePendingAcceptance', params: { count: pendingAcceptanceCount } },
        count: pendingAcceptanceCount,
        severity: 'warn',
        ...(includeMoney ? { amount: formattedTotal, currency: singleCurrency } : {}),
        href: '/projects?view=portfolio',
      },
    });
  }

  // Deterministic 0-LLM PII-free Workload Overload & Leave-Conflict alerts (Wave 29C Slice 3, #9779).
  // Strictly numeric-only TodayTitle params: zero task/project/member names or leave reasons.
  if (options.workload && options.workload.tasks.length > 0) {
    const isManagerRole = role === 'owner' || role === 'admin';
    const currentWeekStart = isoWeekStart(todayVn);
    const currentWeekEnd = addLocalDays(currentWeekStart, 6);
    const leaveHorizonEnd = addLocalDays(todayVn, WORKLOAD_LEAVE_CONFLICT_HORIZON_DAYS);

    const holidays =
      options.workload.holidays !== undefined
        ? options.workload.holidays
        : listVietnamHolidaysInWindow(currentWeekStart, currentWeekEnd);

    const capacityByUser = new Map<string, ProjectTodayWorkloadCapacityRow>();
    for (const cap of options.workload.capacities ?? []) {
      if (!isManagerRole && cap.userId !== userId) continue;
      capacityByUser.set(cap.userId, cap);
    }

    const leavesByUser = new Map<string, HrWorkloadApprovedLeave[]>();
    const allowOrgLeaves = isManagerRole && options.workload.leaveScope !== 'self_only';
    for (const leave of options.workload.leaves ?? []) {
      if (!allowOrgLeaves && leave.userId !== userId) continue;
      const list = leavesByUser.get(leave.userId) ?? [];
      list.push(leave);
      leavesByUser.set(leave.userId, list);
    }

    const seenWorkloadTaskIds = new Set<string>();
    const weekAggByUser = new Map<string, { estimatedMinutes: number; openTasks: number }>();
    let leaveConflictCount = 0;

    for (const wt of options.workload.tasks) {
      if (!isManagerRole && wt.assigneeUserId !== userId) continue;
      if (seenWorkloadTaskIds.has(wt.taskId)) continue;
      seenWorkloadTaskIds.add(wt.taskId);

      if (wt.dueDate >= currentWeekStart && wt.dueDate <= currentWeekEnd) {
        const agg = weekAggByUser.get(wt.assigneeUserId) ?? { estimatedMinutes: 0, openTasks: 0 };
        agg.openTasks += 1;
        if (wt.estimatedMinutes !== null && wt.estimatedMinutes > 0) {
          agg.estimatedMinutes += wt.estimatedMinutes;
        }
        weekAggByUser.set(wt.assigneeUserId, agg);
      }

      if (wt.dueDate >= todayVn && wt.dueDate <= leaveHorizonEnd) {
        const userLeaves = leavesByUser.get(wt.assigneeUserId);
        if (userLeaves && userLeaves.some((leave) => wt.dueDate >= leave.startOn && wt.dueDate <= leave.endOn)) {
          leaveConflictCount += 1;
        }
      }
    }

    let overloadedMembersCount = 0;
    let selfOverloadedPct = 0;

    for (const [uid, agg] of weekAggByUser) {
      const cap = capacityByUser.get(uid);
      const baseWeeklyMinutes = cap?.weeklyMinutes ?? PROJECT_WORKLOAD_DEFAULT_WEEKLY_MINUTES;
      const maxActiveTasks = cap !== undefined ? cap.maxActiveTasks : PROJECT_WORKLOAD_DEFAULT_MAX_ACTIVE_TASKS;
      const availability = computeMemberWeekAvailability({
        weekStart: currentWeekStart,
        baseWeeklyMinutes,
        holidays,
        leaves: leavesByUser.get(uid) ?? [],
      });
      const overloadState = computeOverloadState(agg.estimatedMinutes, agg.openTasks, {
        weeklyMinutes: availability.effectiveWeeklyMinutes,
        maxActiveTasks,
      });
      if (!overloadState.overloaded) continue;

      if (isManagerRole) {
        overloadedMembersCount += 1;
      } else if (uid === userId) {
        selfOverloadedPct = overloadState.overloadReasons.includes('minutes')
          ? computeWorkloadUtilizationPct(agg.estimatedMinutes, availability.effectiveWeeklyMinutes)
          : maxActiveTasks !== null && maxActiveTasks > 0
            ? computeWorkloadUtilizationPct(agg.openTasks, maxActiveTasks)
            : 100;
      }
    }

    if (isManagerRole && overloadedMembersCount > 0) {
      prioritized.push({
        priority: 1,
        sortMs: -overloadedMembersCount,
        dedupeKey: 'workload-overloaded-members',
        taskId: '',
        projectId: '',
        item: {
          kind: 'flag',
          app: 'projects',
          id: 'workload-overloaded-members',
          title: { key: 'projects.workloadOverloadedMembers', params: { count: overloadedMembersCount } },
          count: overloadedMembersCount,
          severity: 'warn',
          href: '/projects?tab=workload&filter=overloaded',
        },
      });
    } else if (!isManagerRole && selfOverloadedPct > 0) {
      prioritized.push({
        priority: 1,
        sortMs: -selfOverloadedPct,
        dedupeKey: 'workload-self-overloaded',
        taskId: '',
        projectId: '',
        item: {
          kind: 'flag',
          app: 'projects',
          id: 'workload-self-overloaded',
          title: { key: 'projects.workloadSelfOverloaded', params: { pct: selfOverloadedPct } },
          severity: 'warn',
          href: '/projects?tab=workload&filter=overloaded',
        },
      });
    }

    if (leaveConflictCount > 0) {
      prioritized.push({
        priority: 1,
        sortMs: -leaveConflictCount,
        dedupeKey: 'workload-leave-conflicts',
        taskId: '',
        projectId: '',
        item: {
          kind: 'flag',
          app: 'projects',
          id: 'workload-leave-conflicts',
          title: { key: 'projects.workloadLeaveConflicts', params: { count: leaveConflictCount } },
          count: leaveConflictCount,
          severity: 'warn',
          href: '/projects?tab=workload&filter=leave_conflict',
        },
      });
    }
  }

  for (const row of rows) {
    if (row.status === 'done' || row.status === 'cancelled') continue;

    // A task with no seat (assignee_position_id IS NULL) belongs to the org's owners (docs/plan/projects.md §3).
    const isMySeat =
      row.assigneePositionId !== null && row.holderUserId === userId && row.positionStatus !== 'archived';
    const isMine = isMySeat || (isOwner && row.assigneePositionId === null);
    // Removed project owners leave owner_user_id NULL, which falls back to the org's owners.
    const isProjectOwner = row.ownerUserId === userId || (row.ownerUserId === null && isOwner);
    if (!isMine && !isProjectOwner) continue;

    const href = `/projects/${row.projectId}`;
    const dueDate = row.due === null ? null : toDate(row.due);
    const dueMs = dueDate !== null && !Number.isNaN(dueDate.getTime()) ? dueDate.getTime() : null;
    const updatedMs = toDate(row.updatedAt).getTime();
    const createdMs = toDate(row.createdAt).getTime();

    const blockedCount = row.blockedCount ?? 0;
    const isOverdue = dueDate !== null && dueMs !== null && dueMs < nowMs;
    const isBottleneck = blockedCount > 0;
    const isWaitingStuck =
      isProjectOwner && row.status === 'waiting' && !Number.isNaN(updatedMs) && updatedMs <= stuckCutoffMs;
    // An unassigned root task (assignee_position_id IS NULL) or archived seat is not a vacant seat.
    const isVacant =
      isProjectOwner &&
      row.assigneePositionId !== null &&
      row.positionStatus !== 'archived' &&
      row.holderUserId === null &&
      row.holderAgentId === null;
    const isDueToday =
      isMine && dueDate !== null && dueMs !== null && dueMs >= nowMs && vietnamToday(dueDate) === todayVn;

    if (isOverdue) {
      const overdueDays = Math.floor((nowMs - dueMs) / DAY_MS);
      prioritized.push({
        priority: 0,
        sortMs: dueMs,
        dedupeKey: `task:${row.taskId}`,
        taskId: row.taskId,
        projectId: row.projectId,
        item: {
          kind: 'flag',
          app: 'projects',
          id: `overdue:${row.taskId}`,
          title: overdueTitle(isMine, overdueDays),
          severity: 'warn',
          dueAt: dueDate.toISOString(),
          href,
        },
      });
    } else if (isBottleneck) {
      prioritized.push({
        priority: 1,
        sortMs: -blockedCount,
        dedupeKey: `task:${row.taskId}`,
        taskId: row.taskId,
        projectId: row.projectId,
        item: {
          kind: 'flag',
          app: 'projects',
          id: `bottleneck:${row.taskId}`,
          title: { key: 'projects.blockingTasks', params: { count: blockedCount } },
          severity: 'warn',
          ...(dueDate && dueMs !== null ? { dueAt: dueDate.toISOString() } : {}),
          href,
        },
      });
    } else if (isWaitingStuck) {
      const waitingDays = Math.floor((nowMs - updatedMs) / DAY_MS);
      prioritized.push({
        priority: 2,
        sortMs: updatedMs,
        dedupeKey: `task:${row.taskId}`,
        taskId: row.taskId,
        projectId: row.projectId,
        item: {
          kind: 'flag',
          app: 'projects',
          id: `waiting:${row.taskId}`,
          title: { key: 'projects.waitingStuck', params: { days: waitingDays } },
          severity: 'warn',
          href,
        },
      });
    } else if (isVacant) {
      prioritized.push({
        priority: 3,
        sortMs: dueMs ?? (Number.isNaN(createdMs) ? 0 : createdMs),
        dedupeKey: `task:${row.taskId}`,
        taskId: row.taskId,
        projectId: row.projectId,
        item: {
          kind: 'flag',
          app: 'projects',
          id: `vacant:${row.taskId}`,
          title: { key: 'projects.vacantSeat', params: {} },
          severity: 'warn',
          href,
        },
      });
    } else if (isDueToday) {
      prioritized.push({
        priority: 4,
        sortMs: dueMs,
        dedupeKey: `task:${row.taskId}`,
        taskId: row.taskId,
        projectId: row.projectId,
        item: {
          kind: 'deadline',
          app: 'projects',
          id: `due:${row.taskId}`,
          title: { key: 'projects.taskDueToday', params: {} },
          dueAt: dueDate.toISOString(),
          href,
        },
      });
    }
  }

  prioritized.sort(
    (a, b) =>
      a.priority - b.priority ||
      a.sortMs - b.sortMs ||
      byText(a.taskId, b.taskId) ||
      byText(a.projectId, b.projectId) ||
      byText(a.item.id, b.item.id),
  );

  const deduped: TodayItem[] = [];
  const seenKeys = new Set<string>();
  for (const entry of prioritized) {
    if (seenKeys.has(entry.dedupeKey)) continue;
    seenKeys.add(entry.dedupeKey);
    deduped.push(entry.item);
  }

  const totalCount = Math.max(deduped.length, options.totalCount ?? 0);
  if (totalCount <= TODAY_ITEMS_MAX) {
    return zTodayItems.parse(deduped);
  }

  const headCount = TODAY_ITEMS_MAX - 1;
  const head = deduped.slice(0, headCount);
  const overflow = totalCount - head.length;
  return zTodayItems.parse([
    ...head,
    {
      kind: 'flag',
      app: 'projects',
      id: 'more',
      title: { key: 'projects.more', params: { count: overflow } },
      count: overflow,
      severity: 'warn',
      href: '/projects',
    },
  ]);
}

export const projectsToday = defineQuery({
  name: 'projects.today',
  // `now` is only passed by deterministic tests; Home passes {}.
  input: z.object({ now: z.iso.datetime({ offset: true }).optional() }),
  access: ALL,
  handler: async (ctx, input): Promise<TodayItem[]> => {
    if (ctx.actor.type !== 'user' || ctx.role === null || ctx.role === 'viewer') return [];
    const userId = ctx.actor.userId;
    const isOwner = ctx.role === 'owner';
    const now = input.now ? new Date(input.now) : new Date();
    const todayVn = vietnamToday(now);
    const vnTomorrowStart = new Date(Date.parse(`${todayVn}T00:00:00.000+07:00`) + DAY_MS);
    const stuckCutoff = new Date(now.getTime() - STUCK_WAITING_DAYS * DAY_MS);

    // Build exact SQL predicates matching projectsTodayItemsOf so non-actionable rows (such as another person's
    // tasks due later today) never enter the window and lower-priority items cannot push overdue or stuck flags past LIMIT.
    const isMySeatExpr = sql<boolean>`t.assignee_position_id IS NOT NULL AND pos.holder_user_id = ${userId} AND pos.status IS DISTINCT FROM 'archived'`;
    const isMineExpr = isOwner
      ? sql<boolean>`((${isMySeatExpr}) OR t.assignee_position_id IS NULL)`
      : isMySeatExpr;
    const isProjectOwnerExpr = isOwner
      ? sql<boolean>`(p.owner_user_id = ${userId} OR p.owner_user_id IS NULL)`
      : sql<boolean>`p.owner_user_id = ${userId}`;
    const isVacantSeatExpr = sql<boolean>`t.assignee_position_id IS NOT NULL AND pos.holder_user_id IS NULL AND pos.holder_agent_id IS NULL AND pos.status IS DISTINCT FROM 'archived'`;

    const isOverdueExpr = sql<boolean>`t.due IS NOT NULL AND t.due < ${now} AND ((${isMineExpr}) OR (${isProjectOwnerExpr}))`;
    const isBottleneckExpr = sql<boolean>`dep.blocked_count > 0 AND ((${isMineExpr}) OR (${isProjectOwnerExpr}))`;
    const isWaitingStuckExpr = sql<boolean>`(${isProjectOwnerExpr}) AND t.status = 'waiting' AND t.updated_at <= ${stuckCutoff}`;
    const isVacantItemExpr = sql<boolean>`(${isProjectOwnerExpr}) AND (${isVacantSeatExpr})`;
    const isDueTodayExpr = sql<boolean>`(${isMineExpr}) AND t.due IS NOT NULL AND t.due >= ${now} AND t.due < ${vnTomorrowStart}`;

    const base = ctx.trx
      .selectFrom('ludy_projects.project_task as pt')
      .innerJoin('ludy_projects.project as p', (join) =>
        join.onRef('p.org_id', '=', 'pt.org_id').onRef('p.id', '=', 'pt.project_id'),
      )
      // Enforce unique task_pkey (org_id, id) lookup per project_task row under RLS security barriers
      // so stale stats after bulk writes never fall back to a quadratic Nested Loop between pt and task.
      .innerJoinLateral(
        (eb) =>
          eb
            .selectFrom('ludy_kernel.task as tk')
            .select([
              'tk.org_id',
              'tk.id',
              'tk.status',
              'tk.due',
              'tk.updated_at',
              'tk.created_at',
              'tk.assignee_position_id',
            ])
            .whereRef('tk.org_id', '=', 'pt.org_id')
            .whereRef('tk.id', '=', 'pt.task_id')
            .where('tk.status', 'not in', ['done', 'cancelled'])
            .orderBy('tk.org_id', 'asc')
            .orderBy('tk.id', 'asc')
            .limit(1)
            .as('t'),
        (join) => join.onTrue(),
      )
      .leftJoin('ludy_kernel.position as pos', (join) =>
        join.onRef('pos.org_id', '=', 't.org_id').onRef('pos.id', '=', 't.assignee_position_id'),
      )
      .leftJoin(
        sql<{ blocked_count: number }>`LATERAL (
          SELECT pg_catalog.count(*)::int AS blocked_count
            FROM ludy_projects.task_dependency d
            JOIN ludy_kernel.task bt
              ON bt.org_id = d.org_id AND bt.id = d.blocked_task_id
           WHERE d.org_id = pt.org_id
             AND d.project_id = pt.project_id
             AND d.blocker_task_id = t.id
             AND bt.status NOT IN ('done', 'cancelled')
        )`.as('dep'),
        (join) => join.onTrue(),
      )
      .where('pt.org_id', '=', ctx.orgId)
      .where('p.org_id', '=', ctx.orgId)
      .where('p.is_template', '=', false)
      .where('p.status', '=', 'active')
      .where(sql<boolean>`((${isOverdueExpr}) OR (${isBottleneckExpr}) OR (${isWaitingStuckExpr}) OR (${isVacantItemExpr}) OR (${isDueTodayExpr}))`);

    const isBudgetManagerExpr =
      ctx.role === 'owner' || ctx.role === 'admin'
        ? sql<boolean>`TRUE`
        : sql<boolean>`p.owner_user_id = ${userId}`;
    const isWorkloadManagerRole = ctx.role === 'owner' || ctx.role === 'admin';
    const isWorkloadAssigneeScopeExpr = isWorkloadManagerRole
      ? sql<boolean>`TRUE`
      : sql<boolean>`pos.holder_user_id = ${userId}::uuid`;
    const isWorkloadCapacityScopeExpr = isWorkloadManagerRole
      ? sql<boolean>`TRUE`
      : sql<boolean>`mc.user_id = ${userId}::uuid`;
    const currentWeekStart = isoWeekStart(todayVn);
    const currentWeekEnd = addLocalDays(currentWeekStart, 6);
    const leaveHorizonEnd = addLocalDays(todayVn, WORKLOAD_LEAVE_CONFLICT_HORIZON_DAYS);
    const workloadWindowEnd = leaveHorizonEnd >= currentWeekEnd ? leaveHorizonEnd : currentWeekEnd;
    const workloadWindowStartInstant = `${currentWeekStart}T00:00:00.000+07:00`;
    const workloadWindowEndExclusiveInstant = `${addLocalDays(workloadWindowEnd, 1)}T00:00:00.000+07:00`;
    const acceptedStaleCutoff = new Date(now.getTime() - ACCEPTED_UNBILLED_STALE_DAYS * DAY_MS);

    const [rows, budgetAggRes, okrSlipRes, milestoneBillingRes, workloadTaskRes, workloadCapacityRes] = await Promise.all([
      base
        .select([
          't.id as taskId',
          'pt.project_id as projectId',
          'p.owner_user_id as ownerUserId',
          't.status',
          't.due',
          't.updated_at as updatedAt',
          't.created_at as createdAt',
          't.assignee_position_id as assigneePositionId',
          'pos.holder_user_id as holderUserId',
          'pos.holder_agent_id as holderAgentId',
          'pos.status as positionStatus',
          sql<number>`dep.blocked_count`.as('blockedCount'),
        ])
        .orderBy(
          sql`CASE
            WHEN ${isOverdueExpr} THEN 0
            WHEN ${isBottleneckExpr} THEN 1
            WHEN ${isWaitingStuckExpr} THEN 2
            WHEN ${isVacantItemExpr} THEN 3
            ELSE 4
          END ASC`,
        )
        .orderBy(
          sql`CASE
            WHEN NOT (${isOverdueExpr}) AND (${isBottleneckExpr}) THEN -dep.blocked_count
            ELSE 0
          END ASC`,
        )
        .orderBy(
          sql`CASE
            WHEN ${isOverdueExpr} THEN t.due
            WHEN ${isBottleneckExpr} THEN COALESCE(t.due, t.created_at)
            WHEN ${isWaitingStuckExpr} THEN t.updated_at
            WHEN ${isVacantItemExpr} THEN COALESCE(t.due, t.created_at)
            ELSE t.due
          END ASC`,
        )
        .orderBy('t.id', 'asc')
        .orderBy('pt.project_id', 'asc')
        .limit(PROJECT_TODAY_ROW_LIMIT)
        .execute(),
      sql<{
        project_id: string;
        owner_user_id: string | null;
        billing_mode: string | null;
        budget_amount: string | null;
        budget_currency: string;
        budget_hours: string | null;
        default_hourly_cost_rate: string | null;
        billable_minutes: number;
        spent_amount: string;
        labor_minutes_total: number;
        labor_cost_amount: string;
        has_explicit_cost_rate: boolean;
        expense_count: number;
        expense_total_amount: string;
      }>`
        SELECT
          p.id AS project_id,
          p.owner_user_id,
          p.billing_mode,
          p.budget_amount::text AS budget_amount,
          p.budget_currency,
          p.budget_hours::text AS budget_hours,
          p.default_hourly_cost_rate::text AS default_hourly_cost_rate,
          COALESCE(agg.billable_minutes, 0)::int AS billable_minutes,
          COALESCE(agg.spent_amount, 0)::text AS spent_amount,
          COALESCE(agg.labor_minutes_total, 0)::int AS labor_minutes_total,
          COALESCE(agg.labor_cost_amount, 0)::text AS labor_cost_amount,
          COALESCE(agg.has_explicit_cost_rate, false) AS has_explicit_cost_rate,
          COALESCE(exp.expense_count, 0)::int AS expense_count,
          COALESCE(exp.expense_total_amount, 0)::text AS expense_total_amount
        FROM ludy_projects.project p
        LEFT JOIN LATERAL (
          SELECT
            pg_catalog.sum(CASE WHEN te.billable THEN te.duration_minutes ELSE 0 END) AS billable_minutes,
            pg_catalog.sum(
              CASE
                WHEN te.billable AND te.hourly_rate IS NOT NULL
                THEN pg_catalog.round((te.duration_minutes::numeric * te.hourly_rate) / 60, 2)
                ELSE 0
              END
            ) AS spent_amount,
            pg_catalog.sum(CASE WHEN te.duration_minutes > 0 THEN te.duration_minutes ELSE 0 END) AS labor_minutes_total,
            pg_catalog.sum(
              CASE
                WHEN te.duration_minutes > 0
                THEN pg_catalog.round(
                  (te.duration_minutes::numeric * COALESCE(te.cost_rate, p.default_hourly_cost_rate, 0)) / 60,
                  4
                )
                ELSE 0
              END
            ) AS labor_cost_amount,
            COALESCE(pg_catalog.bool_or(te.cost_rate IS NOT NULL), false) AS has_explicit_cost_rate
          FROM ludy_projects.time_entry te
          WHERE te.org_id = p.org_id
            AND te.project_id = p.id
            AND te.ended_at IS NOT NULL
            AND te.duration_minutes IS NOT NULL
            AND te.duration_minutes > 0
            AND (
              te.task_id IS NULL
              OR EXISTS (
                SELECT 1
                FROM ludy_kernel.task t
                WHERE t.org_id = te.org_id
                  AND t.id = te.task_id
              )
            )
        ) agg ON TRUE
        LEFT JOIN LATERAL (
          SELECT
            pg_catalog.count(*)::int AS expense_count,
            COALESCE(pg_catalog.sum(pe.amount), 0) AS expense_total_amount
          FROM ludy_projects.project_expense pe
          WHERE pe.org_id = p.org_id
            AND pe.project_id = p.id
            AND pe.currency = p.budget_currency
        ) exp ON TRUE
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND NOT p.is_template
          AND p.status = 'active'
          AND (p.budget_amount IS NOT NULL OR p.budget_hours IS NOT NULL)
          AND ${isBudgetManagerExpr}
        ORDER BY p.updated_at DESC, p.id ASC
        LIMIT ${PROJECT_TODAY_BUDGET_LIMIT}`.execute(ctx.trx),
      // Strictly caller ludy_tenant RLS: private projects invisible to the caller never enter this read.
      sql<{
        project_id: string;
        owner_user_id: string | null;
        hr_okr_objective_id: string;
        health_status: string | null;
        target_on: string | null;
        billing_mode: string | null;
        budget_amount: string | null;
        budget_currency: string;
        budget_hours: string | null;
        overdue_tasks: number;
        slipping_milestones: number;
        billable_minutes: number;
        spent_amount: string;
      }>`
        SELECT
          p.id AS project_id,
          p.owner_user_id,
          p.hr_okr_objective_id,
          p.health_status,
          p.target_on::text AS target_on,
          p.billing_mode,
          p.budget_amount::text AS budget_amount,
          p.budget_currency,
          p.budget_hours::text AS budget_hours,
          COALESCE(ts.overdue_tasks, 0)::int AS overdue_tasks,
          COALESCE(ms.slipping_milestones, 0)::int AS slipping_milestones,
          COALESCE(te_agg.billable_minutes, 0)::int AS billable_minutes,
          COALESCE(te_agg.spent_amount, 0)::text AS spent_amount
        FROM ludy_projects.project p
        LEFT JOIN LATERAL (
          SELECT pg_catalog.count(t.id)::int AS overdue_tasks
          FROM ludy_projects.project_task pt
          JOIN ludy_kernel.task t
            ON t.org_id = pt.org_id
           AND t.id = pt.task_id
          WHERE pt.org_id = p.org_id
            AND pt.project_id = p.id
            AND t.status IN ('todo', 'in_progress', 'waiting', 'in_review')
            AND t.due IS NOT NULL
            AND (t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date < ${todayVn}::date
        ) ts ON TRUE
        LEFT JOIN LATERAL (
          SELECT pg_catalog.count(*)::int AS slipping_milestones
          FROM ludy_projects.project_milestone pm
          WHERE pm.org_id = p.org_id
            AND pm.project_id = p.id
            AND pm.status NOT IN ('completed', 'archived')
            AND pm.target_on IS NOT NULL
            AND pm.target_on < ${todayVn}::date
        ) ms ON TRUE
        LEFT JOIN LATERAL (
          SELECT
            pg_catalog.sum(CASE WHEN te.billable THEN te.duration_minutes ELSE 0 END) AS billable_minutes,
            pg_catalog.sum(
              CASE
                WHEN te.billable AND te.hourly_rate IS NOT NULL
                THEN pg_catalog.round((te.duration_minutes::numeric * te.hourly_rate) / 60, 2)
                ELSE 0
              END
            ) AS spent_amount
          FROM ludy_projects.time_entry te
          WHERE te.org_id = p.org_id
            AND te.project_id = p.id
            AND te.ended_at IS NOT NULL
            AND te.duration_minutes IS NOT NULL
            AND te.duration_minutes > 0
            AND (
              te.task_id IS NULL
              OR EXISTS (
                SELECT 1
                FROM ludy_kernel.task t
                WHERE t.org_id = te.org_id
                  AND t.id = te.task_id
              )
            )
        ) te_agg ON TRUE
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND NOT p.is_template
          AND p.status = 'active'
          AND p.hr_okr_objective_id IS NOT NULL
          AND ${isBudgetManagerExpr}
        ORDER BY p.updated_at DESC, p.id ASC
        LIMIT ${PROJECT_TODAY_OKR_LIMIT}`.execute(ctx.trx),
      // Strictly caller ludy_tenant RLS & manager-only visibility: private projects invisible to the caller never enter this read.
      sql<{
        milestone_id: string;
        project_id: string;
        owner_user_id: string | null;
        status: string;
        billable_amount: string;
        billing_currency: string;
        billing_status: string;
        billing_due_on: string | null;
        accepted_at: Date | string | null;
        billed_amount: string | null;
        collected_amount: string | null;
        task_count: number;
        done_task_count: number;
      }>`
        SELECT
          pm.id AS milestone_id,
          pm.project_id,
          p.owner_user_id,
          pm.status,
          pm.billable_amount::text AS billable_amount,
          pm.billing_currency,
          pm.billing_status,
          pm.billing_due_on::text AS billing_due_on,
          pm.accepted_at,
          pm.billed_amount::text AS billed_amount,
          pm.collected_amount::text AS collected_amount,
          COALESCE(tc.task_count, 0)::int AS task_count,
          COALESCE(tc.done_task_count, 0)::int AS done_task_count
        FROM ludy_projects.project_milestone pm
        JOIN ludy_projects.project p
          ON p.org_id = pm.org_id
         AND p.id = pm.project_id
        LEFT JOIN LATERAL (
          SELECT
            pg_catalog.count(t.id)::int AS task_count,
            pg_catalog.count(t.id) FILTER (WHERE t.status = 'done')::int AS done_task_count
          FROM ludy_projects.project_task pt
          JOIN ludy_kernel.task t
            ON t.org_id = pt.org_id
           AND t.id = pt.task_id
          WHERE pt.org_id = pm.org_id
            AND pt.project_id = pm.project_id
            AND pt.milestone_id = pm.id
        ) tc ON TRUE
        WHERE pm.org_id = ${ctx.orgId}::uuid
          AND p.org_id = ${ctx.orgId}::uuid
          AND NOT p.is_template
          AND p.status = 'active'
          AND pm.status <> 'archived'
          AND pm.billable_amount IS NOT NULL
          AND pm.billable_amount > 0
          AND ${isBudgetManagerExpr}
          AND (
            (
              (
                pm.status = 'completed'
                OR (COALESCE(tc.task_count, 0) > 0 AND COALESCE(tc.done_task_count, 0) = COALESCE(tc.task_count, 0))
              )
              AND pm.billing_status IN ('none', 'ready_for_acceptance')
            )
            OR (
              pm.billing_due_on IS NOT NULL
              AND pm.billing_due_on < ${todayVn}::date
              AND pm.billing_status <> 'collected'
            )
            OR (
              pm.billing_status = 'accepted'
              AND pm.accepted_at IS NOT NULL
              AND pm.accepted_at < ${acceptedStaleCutoff}
            )
          )
        ORDER BY pm.billing_due_on ASC NULLS LAST, pm.id ASC
        LIMIT ${PROJECT_TODAY_MILESTONE_BILLING_LIMIT}`.execute(ctx.trx),
      // Single batched current-week + 14-day workload read under caller ludy_tenant RLS (#2604 zero-oracle).
      sql<{
        task_id: string;
        assignee_user_id: string;
        due_date: string;
        estimated_minutes: number | null;
      }>`
        SELECT
          t.id AS task_id,
          pos.holder_user_id AS assignee_user_id,
          (t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS due_date,
          pt.estimated_minutes
        FROM ludy_projects.project_task pt
        JOIN ludy_projects.project p
          ON p.org_id = pt.org_id
         AND p.id = pt.project_id
        JOIN ludy_kernel.task t
          ON t.org_id = pt.org_id
         AND t.id = pt.task_id
        JOIN ludy_kernel.position pos
          ON pos.org_id = t.org_id
         AND pos.id = t.assignee_position_id
        JOIN ludy_kernel.tenant_member tm
          ON tm.org_id = pos.org_id
         AND tm.user_id = pos.holder_user_id
        WHERE pt.org_id = ${ctx.orgId}::uuid
          AND p.org_id = ${ctx.orgId}::uuid
          AND NOT p.is_template
          AND p.status = 'active'
          AND t.status NOT IN ('done', 'cancelled')
          AND t.due IS NOT NULL
          AND t.due >= ${workloadWindowStartInstant}::timestamptz
          AND t.due < ${workloadWindowEndExclusiveInstant}::timestamptz
          AND pos.holder_user_id IS NOT NULL
          AND pos.status IS DISTINCT FROM 'archived'
          AND ${isWorkloadAssigneeScopeExpr}
        ORDER BY t.due ASC, t.id ASC
        LIMIT ${PROJECT_WORKLOAD_TASKS_LIMIT}`.execute(ctx.trx),
      sql<{
        user_id: string;
        weekly_minutes: number;
        max_active_tasks: number | null;
      }>`
        SELECT
          mc.user_id,
          mc.weekly_minutes,
          mc.max_active_tasks
        FROM ludy_projects.member_capacity mc
        WHERE mc.org_id = ${ctx.orgId}::uuid
          AND ${isWorkloadCapacityScopeExpr}
        ORDER BY mc.user_id ASC
        LIMIT ${PROJECT_TODAY_WORKLOAD_CAPACITY_LIMIT}`.execute(ctx.trx),
    ]);

    const budgetRows: ProjectTodayBudgetRow[] = budgetAggRes.rows.map((r) => ({
      projectId: r.project_id,
      ownerUserId: r.owner_user_id,
      billingMode: r.billing_mode as ProjectBillingMode | null,
      budgetAmount: r.budget_amount,
      budgetCurrency: r.budget_currency as ProjectBudgetCurrency,
      budgetHours: r.budget_hours,
      billableMinutes: Number(r.billable_minutes ?? 0),
      spentAmount: r.spent_amount ?? '0',
      defaultHourlyCostRate: r.default_hourly_cost_rate,
      laborMinutesTotal: Number(r.labor_minutes_total ?? 0),
      laborCostAmount: r.labor_cost_amount ?? '0',
      expenseTotalAmount: r.expense_total_amount ?? '0',
      expenseCount: Number(r.expense_count ?? 0),
      hasExplicitCostRate: Boolean(r.has_explicit_cost_rate),
    }));

    let okrSlipRows: ProjectTodayOkrSlipRow[] = [];
    if (okrSlipRes.rows.length > 0 && (await hrModuleAvailable(ctx))) {
      const objectiveIds = Array.from(new Set(okrSlipRes.rows.map((r) => r.hr_okr_objective_id))).slice(0, 200);
      const { hrAvailable, objectives } = await fetchHrOkrAlignment(ctx, {
        includeArchived: false,
        objectiveIds,
      });
      if (hrAvailable && objectives.length > 0) {
        const activeObjectiveIds = new Set(
          objectives
            .filter((o) => o.scope === 'company' && o.status !== 'completed' && o.status !== 'archived')
            .map((o) => o.id),
        );
        okrSlipRows = okrSlipRes.rows
          .filter((r) => activeObjectiveIds.has(r.hr_okr_objective_id))
          .map((r) => ({
            projectId: r.project_id,
            ownerUserId: r.owner_user_id,
            hrOkrObjectiveId: r.hr_okr_objective_id,
            healthStatus: (r.health_status ?? null) as ProjectHealthStatus | null,
            targetOn: r.target_on,
            overdueTasks: Number(r.overdue_tasks ?? 0),
            slippingMilestones: Number(r.slipping_milestones ?? 0),
            billingMode: r.billing_mode as ProjectBillingMode | null,
            budgetAmount: r.budget_amount,
            budgetCurrency: r.budget_currency as ProjectBudgetCurrency,
            budgetHours: r.budget_hours,
            billableMinutes: Number(r.billable_minutes ?? 0),
            spentAmount: r.spent_amount ?? '0',
          }));
      }
    }

    let totalCount: number | undefined;
    if (rows.length === PROJECT_TODAY_ROW_LIMIT) {
      const countRow = await base.select(sql<string>`count(DISTINCT t.id)::text`.as('total')).executeTakeFirst();
      totalCount = Number(countRow?.total ?? rows.length);
    }

    const milestoneBillingRows: ProjectTodayMilestoneBillingRow[] = milestoneBillingRes.rows.map((r) => ({
      milestoneId: r.milestone_id,
      projectId: r.project_id,
      ownerUserId: r.owner_user_id,
      status: r.status as ProjectMilestoneStatus,
      billableAmount: r.billable_amount,
      billingCurrency: r.billing_currency as ProjectBudgetCurrency,
      billingStatus: r.billing_status as ProjectMilestoneBillingStatus,
      billingDueOn: r.billing_due_on,
      acceptedAt: r.accepted_at,
      billedAmount: r.billed_amount,
      collectedAmount: r.collected_amount,
      taskCount: Number(r.task_count ?? 0),
      doneTaskCount: Number(r.done_task_count ?? 0),
    }));

    let workloadContext: ProjectTodayWorkloadContext | undefined;
    if (workloadTaskRes.rows.length > 0) {
      const hrAvailability = await fetchHrWorkloadAvailability(ctx, currentWeekStart, workloadWindowEnd);
      workloadContext = {
        tasks: workloadTaskRes.rows.map((r) => ({
          taskId: r.task_id,
          assigneeUserId: r.assignee_user_id,
          dueDate: r.due_date,
          estimatedMinutes: r.estimated_minutes === null ? null : Number(r.estimated_minutes),
        })),
        capacities: workloadCapacityRes.rows.map((r) => ({
          userId: r.user_id,
          weeklyMinutes: Number(r.weekly_minutes),
          maxActiveTasks: r.max_active_tasks === null ? null : Number(r.max_active_tasks),
        })),
        holidays:
          hrAvailability !== null && hrAvailability.status === 'ok'
            ? hrAvailability.value.holidays
            : listVietnamHolidaysInWindow(currentWeekStart, currentWeekEnd),
        leaves: hrAvailability !== null && hrAvailability.status === 'ok' ? hrAvailability.value.leaves : [],
        leaveScope: hrAvailability !== null && hrAvailability.status === 'ok' ? hrAvailability.value.scope : null,
      };
    }

    return projectsTodayItemsOf(rows, {
      userId,
      role: ctx.role,
      now,
      budgetRows,
      okrSlipRows,
      milestoneBillingRows,
      ...(workloadContext === undefined ? {} : { workload: workloadContext }),
      ...(totalCount === undefined ? {} : { totalCount }),
    });
  },
});
