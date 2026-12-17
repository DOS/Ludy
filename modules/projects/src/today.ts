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
  TODAY_ITEMS_MAX,
  vietnamToday,
  zTodayItems,
  type ProjectBillingMode,
  type ProjectBudgetCurrency,
  type TodayItem,
  type TodayTitle,
} from '@ludy/kernel-contract';
import {
  computeProjectBudgetSummaryFromTotals,
  computeProjectMarginSummaryFromTotals,
  effectiveProjectBudgetBurnFloorInt,
  money,
} from '@ludy/l10n-vn';
import { defineQuery } from '@ludy/kernel-runtime';
import { canManageProject } from './shared.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

const DAY_MS = 86_400_000;
const PROJECT_TODAY_ROW_LIMIT = 500;
const PROJECT_TODAY_BUDGET_LIMIT = 200;
const TODAY_AMOUNT_RE = /^-?\d{1,16}(\.\d{1,8})?$/;
export const STUCK_WAITING_DAYS = 3;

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

    const [rows, budgetAggRes] = await Promise.all([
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

    let totalCount: number | undefined;
    if (rows.length === PROJECT_TODAY_ROW_LIMIT) {
      const countRow = await base.select(sql<string>`count(DISTINCT t.id)::text`.as('total')).executeTakeFirst();
      totalCount = Number(countRow?.total ?? rows.length);
    }

    return projectsTodayItemsOf(rows, {
      userId,
      role: ctx.role,
      now,
      budgetRows,
      ...(totalCount === undefined ? {} : { totalCount }),
    });
  },
});
