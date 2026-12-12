// SPDX-License-Identifier: AGPL-3.0-only
// Cross-Project Portfolio Overview query (Wave 17E Slice 1, Refs #8341).
// Runs strictly under caller RLS (org_id + #2604 private-project visibility + le_scope task visibility)
// with batched zero-N+1 SQL aggregations, derived schedule spans, and decimal.js budget burn summaries.
import { sql } from 'kysely';
import {
  PROJECT_LIST_LIMIT,
  vietnamToday,
  zProjectPortfolioOverviewInput,
  type ProjectBillingMode,
  type ProjectBudgetCurrency,
  type ProjectHealthStatus,
  type ProjectMilestoneStatus,
  type ProjectPortfolioItem,
  type ProjectPortfolioMilestone,
  type ProjectPortfolioOverviewResult,
  type ProjectPortfolioOwnerOption,
  type ProjectPortfolioOwnerWorkload,
  type ProjectStatus,
  type ProjectVisibility,
} from '@ludy/kernel-contract';
import { defineQuery } from '@ludy/kernel-runtime';
import {
  READERS,
  canManageProject,
  canWriteProject,
  loadProjectBudgetSummariesBatch,
  memberProfilesMap,
  ownerDisplayName,
  userOf,
} from './shared.ts';

const DEFAULT_ACTIVE_STATUSES: readonly ProjectStatus[] = ['active', 'on_hold', 'done'];
const WORKLOAD_SUMMARY_LIMIT = 20;
const PORTFOLIO_OWNER_OPTIONS_LIMIT = 500;

function escapeLikePattern(value: string): string {
  return value.replace(/[!%_]/g, (ch) => `!${ch}`);
}

function minDate(...values: ReadonlyArray<string | null | undefined>): string | null {
  let best: string | null = null;
  for (const v of values) {
    if (!v) continue;
    if (best === null || v < best) best = v;
  }
  return best;
}

function maxDate(...values: ReadonlyArray<string | null | undefined>): string | null {
  let best: string | null = null;
  for (const v of values) {
    if (!v) continue;
    if (best === null || v > best) best = v;
  }
  return best;
}

export const projectsPortfolioOverview = defineQuery({
  name: 'projects.portfolio.overview',
  input: zProjectPortfolioOverviewInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectPortfolioOverviewResult> => {
    const userId = userOf(ctx.actor);
    const asOfDate = vietnamToday(new Date());
    const canWrite = ctx.role !== null && ctx.role !== 'viewer';

    const emptyResult = (owners: ProjectPortfolioOwnerOption[] = []): ProjectPortfolioOverviewResult => ({
      asOfDate,
      projects: [],
      owners,
      workload: [],
      totals: {
        projectCount: 0,
        onTrackCount: 0,
        atRiskCount: 0,
        offTrackCount: 0,
        unsetHealthCount: 0,
        totalTasks: 0,
        completedTasks: 0,
        overdueTasks: 0,
      },
      canWrite,
      truncated: false,
    });

    if (input.status !== undefined && input.status.length === 0) {
      return emptyResult();
    }

    // Load owners across caller-visible non-template projects so the owner filter dropdown stays stable.
    const visibleOwnerRows = await ctx.trx
      .selectFrom('ludy_projects.project as p')
      .select('p.owner_user_id')
      .distinct()
      .where('p.org_id', '=', ctx.orgId)
      .where('p.is_template', '=', false)
      .where('p.owner_user_id', 'is not', null)
      .orderBy('p.owner_user_id', 'asc')
      .limit(PORTFOLIO_OWNER_OPTIONS_LIMIT)
      .execute();
    const visibleOwnerIds = visibleOwnerRows
      .map((r) => r.owner_user_id)
      .filter((id): id is string => id !== null);

    let q = ctx.trx
      .selectFrom('ludy_projects.project as p')
      .select([
        'p.id',
        'p.name',
        'p.description',
        'p.owner_user_id',
        'p.status',
        'p.visibility',
        'p.start_on',
        'p.target_on',
        'p.health_status',
        'p.billing_mode',
        'p.budget_amount',
        'p.budget_currency',
        'p.budget_hours',
        'p.updated_at',
      ])
      .where('p.org_id', '=', ctx.orgId)
      .where('p.is_template', '=', false);

    if (input.status !== undefined) {
      q = q.where('p.status', 'in', input.status);
    } else if (input.includeArchived !== true) {
      q = q.where('p.status', 'in', [...DEFAULT_ACTIVE_STATUSES]);
    }

    if (input.healthStatus === 'unset') {
      q = q.where('p.health_status', 'is', null);
    } else if (input.healthStatus !== undefined) {
      q = q.where('p.health_status', '=', input.healthStatus);
    }

    if (input.ownerUserId !== undefined) {
      q = q.where('p.owner_user_id', '=', input.ownerUserId);
    }

    if (input.search !== undefined) {
      const pattern = `%${escapeLikePattern(input.search)}%`;
      q = q.where(sql<boolean>`p.name ILIKE ${pattern} ESCAPE '!'`);
    }

    const rows = await q
      .orderBy(sql`p.target_on ASC NULLS LAST`)
      .orderBy('p.updated_at', 'desc')
      .orderBy('p.id', 'desc')
      .limit(PROJECT_LIST_LIMIT + 1)
      .execute();

    const truncated = rows.length > PROJECT_LIST_LIMIT;
    const page = truncated ? rows.slice(0, PROJECT_LIST_LIMIT) : rows;

    if (page.length === 0) {
      const ownerProfiles = await memberProfilesMap(ctx.trx, visibleOwnerIds);
      const owners: ProjectPortfolioOwnerOption[] = visibleOwnerIds
        .map((id) => {
          const p = ownerProfiles.get(id);
          return {
            userId: id,
            displayName: p?.displayName ?? null,
            email: p?.email ?? null,
          };
        })
        .sort((a, b) => (a.displayName ?? a.email ?? a.userId).localeCompare(b.displayName ?? b.email ?? b.userId));
      return emptyResult(owners);
    }

    const projectIds = page.map((r) => r.id);

    const [taskStatsRes, milestoneRows, budgetMap, workloadRes] = await Promise.all([
      // Batched task counts & derived task schedule bounds under caller le_scope RLS.
      sql<{
        project_id: string;
        total_tasks: number;
        completed_tasks: number;
        in_progress_tasks: number;
        overdue_tasks: number;
        min_task_date: string | null;
        max_task_date: string | null;
      }>`
        SELECT
          pt.project_id,
          pg_catalog.count(t.id) FILTER (WHERE t.status <> 'cancelled')::int AS total_tasks,
          pg_catalog.count(t.id) FILTER (WHERE t.status = 'done')::int AS completed_tasks,
          pg_catalog.count(t.id) FILTER (WHERE t.status = 'in_progress')::int AS in_progress_tasks,
          pg_catalog.count(t.id) FILTER (
            WHERE t.status IN ('todo', 'in_progress', 'waiting', 'in_review')
              AND t.due IS NOT NULL
              AND (t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date < ${asOfDate}::date
          )::int AS overdue_tasks,
          pg_catalog.min(
            CASE
              WHEN t.status <> 'cancelled' THEN
                LEAST(pt.start_on, (t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)
              ELSE NULL
            END
          )::text AS min_task_date,
          pg_catalog.max(
            CASE
              WHEN t.status <> 'cancelled' THEN
                GREATEST(pt.start_on, (t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)
              ELSE NULL
            END
          )::text AS max_task_date
        FROM ludy_projects.project_task pt
        JOIN ludy_kernel.task t
          ON t.org_id = pt.org_id
         AND t.id = pt.task_id
        WHERE pt.org_id = ${ctx.orgId}::uuid
          AND pt.project_id = ANY(${projectIds}::uuid[])
        GROUP BY pt.project_id`.execute(ctx.trx),
      // Batched milestones for visible projects ordered by target_on.
      ctx.trx
        .selectFrom('ludy_projects.project_milestone')
        .select(['id', 'project_id', 'name', 'target_on', 'status', 'updated_at'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', 'in', projectIds)
        .where('status', '<>', 'archived')
        .orderBy(sql`target_on ASC NULLS LAST`)
        .orderBy('sort_key', 'asc')
        .orderBy('id', 'asc')
        .limit(2000)
        .execute(),
      // Batched decimal.js budget burn summaries.
      loadProjectBudgetSummariesBatch(
        ctx.trx,
        ctx.orgId,
        page.map((r) => ({
          id: r.id,
          billing_mode: r.billing_mode as ProjectBillingMode | null,
          budget_amount: r.budget_amount,
          budget_currency: r.budget_currency as ProjectBudgetCurrency,
          budget_hours: r.budget_hours,
        })),
      ),
      // Batched member workload across caller-visible projects only.
      sql<{
        user_id: string;
        active_task_count: number;
        overdue_task_count: number;
        project_count: number;
      }>`
        SELECT
          pos.holder_user_id AS user_id,
          pg_catalog.count(t.id)::int AS active_task_count,
          pg_catalog.count(t.id) FILTER (
            WHERE t.due IS NOT NULL
              AND (t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date < ${asOfDate}::date
          )::int AS overdue_task_count,
          pg_catalog.count(DISTINCT pt.project_id)::int AS project_count
        FROM ludy_projects.project_task pt
        JOIN ludy_kernel.task t
          ON t.org_id = pt.org_id
         AND t.id = pt.task_id
        JOIN ludy_kernel.position pos
          ON pos.org_id = t.org_id
         AND pos.id = t.assignee_position_id
        WHERE pt.org_id = ${ctx.orgId}::uuid
          AND pt.project_id = ANY(${projectIds}::uuid[])
          AND t.status IN ('todo', 'in_progress', 'waiting', 'in_review')
          AND pos.holder_user_id IS NOT NULL
        GROUP BY pos.holder_user_id
        ORDER BY overdue_task_count DESC, active_task_count DESC, pos.holder_user_id ASC
        LIMIT ${WORKLOAD_SUMMARY_LIMIT}`.execute(ctx.trx),
    ]);

    const workloadUserIds = workloadRes.rows.map((r) => r.user_id);
    const pageOwnerIds = page.map((r) => r.owner_user_id).filter((id): id is string => id !== null);
    const allProfileIds = [...new Set([...visibleOwnerIds, ...pageOwnerIds, ...workloadUserIds])];
    const profiles = await memberProfilesMap(ctx.trx, allProfileIds);

    const taskStatsByProject = new Map(taskStatsRes.rows.map((r) => [r.project_id, r]));

    const milestonesByProject = new Map<string, ProjectPortfolioMilestone[]>();
    const milestoneDateBoundsByProject = new Map<string, { min: string | null; max: string | null }>();
    for (const m of milestoneRows) {
      const list = milestonesByProject.get(m.project_id) ?? [];
      list.push({
        id: m.id,
        name: m.name,
        dueOn: m.target_on,
        completedAt: m.status === 'completed' ? new Date(m.updated_at).toISOString() : null,
        status: m.status as ProjectMilestoneStatus,
      });
      milestonesByProject.set(m.project_id, list);
      if (m.target_on !== null) {
        const prev = milestoneDateBoundsByProject.get(m.project_id);
        milestoneDateBoundsByProject.set(m.project_id, {
          min: minDate(prev?.min, m.target_on),
          max: maxDate(prev?.max, m.target_on),
        });
      }
    }

    let onTrackCount = 0;
    let atRiskCount = 0;
    let offTrackCount = 0;
    let unsetHealthCount = 0;
    let totalTasksSum = 0;
    let completedTasksSum = 0;
    let overdueTasksSum = 0;

    const projects: ProjectPortfolioItem[] = page.map((r) => {
      const stats = taskStatsByProject.get(r.id);
      const totalTasks = stats?.total_tasks ?? 0;
      const completedTasks = stats?.completed_tasks ?? 0;
      const inProgressTasks = stats?.in_progress_tasks ?? 0;
      const overdueTasks = stats?.overdue_tasks ?? 0;
      const completionPct = totalTasks > 0 ? Math.min(100, Math.max(0, Math.round((completedTasks / totalTasks) * 100))) : 0;

      const msBounds = milestoneDateBoundsByProject.get(r.id);
      const rawDerivedStart = minDate(stats?.min_task_date, msBounds?.min);
      const rawDerivedTarget = maxDate(stats?.max_task_date, msBounds?.max);
      const derivedStartOn = rawDerivedStart ?? rawDerivedTarget;
      const derivedTargetOn = rawDerivedTarget ?? rawDerivedStart;

      const healthStatus = (r.health_status ?? null) as ProjectHealthStatus | null;
      if (healthStatus === 'on_track') onTrackCount += 1;
      else if (healthStatus === 'at_risk') atRiskCount += 1;
      else if (healthStatus === 'off_track') offTrackCount += 1;
      else unsetHealthCount += 1;

      totalTasksSum += totalTasks;
      completedTasksSum += completedTasks;
      overdueTasksSum += overdueTasks;

      const status = r.status as ProjectStatus;

      return {
        id: r.id,
        name: r.name,
        description: r.description,
        ownerUserId: r.owner_user_id,
        ownerName: ownerDisplayName(profiles, r.owner_user_id),
        status,
        visibility: r.visibility as ProjectVisibility,
        startOn: r.start_on,
        targetOn: r.target_on,
        derivedStartOn,
        derivedTargetOn,
        healthStatus,
        totalTasks,
        completedTasks,
        inProgressTasks,
        overdueTasks,
        completionPct,
        milestones: milestonesByProject.get(r.id) ?? [],
        budgetSummary: budgetMap.get(r.id) ?? null,
        canManage: canManageProject(ctx.role, userId, r.owner_user_id),
        canWrite: canWriteProject(ctx.role, status),
        updatedAt: new Date(r.updated_at).toISOString(),
      };
    });

    const owners: ProjectPortfolioOwnerOption[] = visibleOwnerIds
      .map((id) => {
        const p = profiles.get(id);
        return {
          userId: id,
          displayName: p?.displayName ?? null,
          email: p?.email ?? null,
        };
      })
      .sort((a, b) => (a.displayName ?? a.email ?? a.userId).localeCompare(b.displayName ?? b.email ?? b.userId));

    const workload: ProjectPortfolioOwnerWorkload[] = workloadRes.rows.map((r) => {
      const p = profiles.get(r.user_id);
      return {
        userId: r.user_id,
        displayName: p?.displayName ?? null,
        email: p?.email ?? null,
        activeTaskCount: r.active_task_count,
        overdueTaskCount: r.overdue_task_count,
        projectCount: r.project_count,
      };
    });

    return {
      asOfDate,
      projects,
      owners,
      workload,
      totals: {
        projectCount: projects.length,
        onTrackCount,
        atRiskCount,
        offTrackCount,
        unsetHealthCount,
        totalTasks: totalTasksSum,
        completedTasks: completedTasksSum,
        overdueTasks: overdueTasksSum,
      },
      canWrite,
      truncated,
    };
  },
});
