// SPDX-License-Identifier: AGPL-3.0-only
// Wave 27 Slice 1 (#9636, Refs #9635): caller-RLS reverse lookup of projects aligned to Company OKRs.
// Runs strictly under the caller's ludy_tenant RLS (#2604 project_visibility + le_scope task visibility)
// with zero SECURITY DEFINER bypass and zero private-project existence oracle.
import { Decimal } from '@ludy/l10n-vn';
import { sql } from 'kysely';
import {
  PROJECTS_OKR_LINKED_PROJECTS_LIMIT,
  vietnamToday,
  zProjectsOkrLinkedProjectsAsk,
  type ProjectBillingMode,
  type ProjectBudgetCurrency,
  type ProjectBudgetStatus,
  type ProjectHealthStatus,
  type ProjectStatus,
  type ProjectVisibility,
  type ProjectsOkrLinkSource,
  type ProjectsOkrLinkedProject,
  type ProjectsOkrLinkedProjectsResult,
} from '@ludy/kernel-contract';
import { defineQuery } from '@ludy/kernel-runtime';
import { readProjectsGoalsEnabled } from './goals.ts';
import { READERS, loadProjectBudgetSummariesBatch, userOf } from './shared.ts';

interface LinkedProjectCandidate {
  id: string;
  name: string;
  status: ProjectStatus;
  visibility: ProjectVisibility;
  health_status: ProjectHealthStatus | null;
  target_on: string | null;
  billing_mode: ProjectBillingMode | null;
  budget_amount: string | null;
  budget_currency: ProjectBudgetCurrency;
  budget_hours: string | null;
  updated_at: Date | string;
  hrOkrObjectiveId: string | null;
  hrOkrKeyResultId: string | null;
  hasDirect: boolean;
  hasGoal: boolean;
}

function compareCandidates(a: LinkedProjectCandidate, b: LinkedProjectCandidate): number {
  const aTarget = a.target_on ?? '9999-12-31';
  const bTarget = b.target_on ?? '9999-12-31';
  if (aTarget !== bTarget) return aTarget.localeCompare(bTarget);
  const aUpdated = new Date(a.updated_at).getTime();
  const bUpdated = new Date(b.updated_at).getTime();
  if (bUpdated !== aUpdated) return bUpdated - aUpdated;
  return b.id.localeCompare(a.id);
}

function computeCompletionPct(completedTasks: number, totalTasks: number): number {
  if (totalTasks <= 0 || completedTasks <= 0) return 0;
  const pct = new Decimal(completedTasks)
    .div(totalTasks)
    .mul(100)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
    .toNumber();
  return Math.min(100, Math.max(0, pct));
}

function isProjectSlipping(params: {
  status: ProjectStatus;
  healthStatus: ProjectHealthStatus | null;
  overdueTasks: number;
  slippingMilestones: number;
  budgetStatus: ProjectBudgetStatus;
  targetOn: string | null;
  asOfDate: string;
}): boolean {
  if (params.status === 'done' || params.status === 'archived') return false;
  if (params.healthStatus === 'at_risk' || params.healthStatus === 'off_track') return true;
  if (params.overdueTasks > 0 || params.slippingMilestones > 0) return true;
  if (params.budgetStatus === 'warning_80' || params.budgetStatus === 'over_100') return true;
  if (params.targetOn !== null && params.targetOn < params.asOfDate) {
    return true;
  }
  return false;
}

export const projectsOkrLinkedProjects = defineQuery({
  name: 'projects.okr.linked_projects',
  input: zProjectsOkrLinkedProjectsAsk,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectsOkrLinkedProjectsResult> => {
    userOf(ctx.actor);
    const asOfDate = vietnamToday(new Date());
    const objectiveIds = Array.from(new Set(input.objectiveIds ?? []));
    const keyResultIds = Array.from(new Set(input.keyResultIds ?? []));
    const includeArchived = input.includeArchived === true;
    const goalsEnabled = await readProjectsGoalsEnabled(ctx.trx, ctx.orgId);

    if (objectiveIds.length === 0 && keyResultIds.length === 0) {
      return { asOfDate, goalsEnabled, projects: [], truncated: false };
    }

    const fetchLimit = PROJECTS_OKR_LINKED_PROJECTS_LIMIT + 1;

    // 1. Direct project -> HR OKR links (filtered strictly by caller ludy_tenant RLS on project).
    let directQuery = ctx.trx
      .selectFrom('ludy_projects.project as p')
      .select([
        'p.id',
        'p.name',
        'p.status',
        'p.visibility',
        'p.health_status',
        'p.target_on',
        'p.billing_mode',
        'p.budget_amount',
        'p.budget_currency',
        'p.budget_hours',
        'p.updated_at',
        'p.hr_okr_objective_id',
        'p.hr_okr_key_result_id',
      ])
      .where('p.org_id', '=', ctx.orgId)
      .where('p.is_template', '=', false);

    if (!includeArchived) {
      directQuery = directQuery.where('p.status', '<>', 'archived');
    }

    directQuery = directQuery.where((eb) => {
      const clauses = [];
      if (objectiveIds.length > 0) clauses.push(eb('p.hr_okr_objective_id', 'in', objectiveIds));
      if (keyResultIds.length > 0) clauses.push(eb('p.hr_okr_key_result_id', 'in', keyResultIds));
      return eb.or(clauses);
    });

    const directRowsPromise = directQuery
      .orderBy(sql`p.target_on ASC NULLS LAST`)
      .orderBy('p.updated_at', 'desc')
      .orderBy('p.id', 'desc')
      .limit(fetchLimit)
      .execute();

    // 2. Indirect project_goal -> project_goal_link links (only when org projects_goals_enabled = true).
    // Deduplicate per visible project in SQL (DISTINCT ON (p.id)) BEFORE applying LIMIT so projects with many
    // goal/milestone/task links never crowd out later projects or skew the truncated flag.
    interface GoalLinkedProjectRow {
      id: string;
      name: string;
      status: string;
      visibility: string;
      health_status: string | null;
      target_on: string | null;
      billing_mode: string | null;
      budget_amount: string | null;
      budget_currency: string;
      budget_hours: string | null;
      updated_at: Date | string;
      goal_hr_okr_objective_id: string | null;
      goal_hr_okr_key_result_id: string | null;
    }

    const goalRowsPromise: Promise<GoalLinkedProjectRow[]> = goalsEnabled
      ? (async () => {
          const matchClause =
            objectiveIds.length > 0 && keyResultIds.length > 0
              ? sql`(g.hr_okr_objective_id = ANY(${objectiveIds}::uuid[]) OR g.hr_okr_key_result_id = ANY(${keyResultIds}::uuid[]))`
              : objectiveIds.length > 0
                ? sql`g.hr_okr_objective_id = ANY(${objectiveIds}::uuid[])`
                : sql`g.hr_okr_key_result_id = ANY(${keyResultIds}::uuid[])`;
          const archivedClause = includeArchived
            ? sql`true`
            : sql`(p.status <> 'archived' AND g.status <> 'archived')`;
          const orderByClause =
            keyResultIds.length > 0
              ? sql`ORDER BY p.id, CASE WHEN g.hr_okr_key_result_id = ANY(${keyResultIds}::uuid[]) THEN 0 ELSE 1 END ASC, g.updated_at DESC, g.id ASC`
              : sql`ORDER BY p.id, g.updated_at DESC, g.id ASC`;

          const { rows } = await sql<GoalLinkedProjectRow>`
            SELECT *
            FROM (
              SELECT DISTINCT ON (p.id)
                p.id,
                p.name,
                p.status,
                p.visibility,
                p.health_status,
                p.target_on,
                p.billing_mode,
                p.budget_amount,
                p.budget_currency,
                p.budget_hours,
                p.updated_at,
                g.hr_okr_objective_id AS goal_hr_okr_objective_id,
                g.hr_okr_key_result_id AS goal_hr_okr_key_result_id
              FROM ludy_projects.project p
              JOIN ludy_projects.project_goal_link gl
                ON gl.org_id = p.org_id
               AND gl.project_id = p.id
              JOIN ludy_projects.project_goal g
                ON g.org_id = gl.org_id
               AND g.id = gl.goal_id
              WHERE p.org_id = ${ctx.orgId}::uuid
                AND NOT p.is_template
                AND ${archivedClause}
                AND ${matchClause}
              ${orderByClause}
            ) dedup
            ORDER BY dedup.target_on ASC NULLS LAST, dedup.updated_at DESC, dedup.id DESC
            LIMIT ${fetchLimit}`.execute(ctx.trx);
          return rows;
        })()
      : Promise.resolve([]);

    const [directRows, goalRows] = await Promise.all([directRowsPromise, goalRowsPromise]);

    const byProjectId = new Map<string, LinkedProjectCandidate>();
    for (const r of directRows) {
      byProjectId.set(r.id, {
        id: r.id,
        name: r.name,
        status: r.status as ProjectStatus,
        visibility: r.visibility as ProjectVisibility,
        health_status: (r.health_status ?? null) as ProjectHealthStatus | null,
        target_on: r.target_on,
        billing_mode: (r.billing_mode ?? null) as ProjectBillingMode | null,
        budget_amount: r.budget_amount,
        budget_currency: r.budget_currency as ProjectBudgetCurrency,
        budget_hours: r.budget_hours,
        updated_at: r.updated_at,
        hrOkrObjectiveId: r.hr_okr_objective_id,
        hrOkrKeyResultId: r.hr_okr_key_result_id,
        hasDirect: true,
        hasGoal: false,
      });
    }

    const krSet = new Set(keyResultIds);
    for (const r of goalRows) {
      const existing = byProjectId.get(r.id);
      if (existing) {
        existing.hasGoal = true;
        // Prefer a KR-matched goal ref only when the project was not directly linked and had no KR ref yet.
        if (
          !existing.hasDirect &&
          existing.hrOkrKeyResultId === null &&
          r.goal_hr_okr_key_result_id !== null &&
          krSet.has(r.goal_hr_okr_key_result_id)
        ) {
          existing.hrOkrObjectiveId = r.goal_hr_okr_objective_id;
          existing.hrOkrKeyResultId = r.goal_hr_okr_key_result_id;
        }
      } else {
        byProjectId.set(r.id, {
          id: r.id,
          name: r.name,
          status: r.status as ProjectStatus,
          visibility: r.visibility as ProjectVisibility,
          health_status: (r.health_status ?? null) as ProjectHealthStatus | null,
          target_on: r.target_on,
          billing_mode: (r.billing_mode ?? null) as ProjectBillingMode | null,
          budget_amount: r.budget_amount,
          budget_currency: r.budget_currency as ProjectBudgetCurrency,
          budget_hours: r.budget_hours,
          updated_at: r.updated_at,
          hrOkrObjectiveId: r.goal_hr_okr_objective_id,
          hrOkrKeyResultId: r.goal_hr_okr_key_result_id,
          hasDirect: false,
          hasGoal: true,
        });
      }
    }

    const merged = Array.from(byProjectId.values()).sort(compareCandidates);
    const truncated = merged.length > PROJECTS_OKR_LINKED_PROJECTS_LIMIT;
    const page = truncated ? merged.slice(0, PROJECTS_OKR_LINKED_PROJECTS_LIMIT) : merged;

    if (page.length === 0) {
      return { asOfDate, goalsEnabled, projects: [], truncated: false };
    }

    const projectIds = page.map((p) => p.id);

    const [taskStatsRes, slippingMilestonesRes, budgetMap] = await Promise.all([
      sql<{
        project_id: string;
        total_tasks: number;
        completed_tasks: number;
        overdue_tasks: number;
      }>`
        SELECT
          pt.project_id,
          pg_catalog.count(t.id) FILTER (WHERE t.status <> 'cancelled')::int AS total_tasks,
          pg_catalog.count(t.id) FILTER (WHERE t.status = 'done')::int AS completed_tasks,
          pg_catalog.count(t.id) FILTER (
            WHERE t.status IN ('todo', 'in_progress', 'waiting', 'in_review')
              AND t.due IS NOT NULL
              AND (t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date < ${asOfDate}::date
          )::int AS overdue_tasks
        FROM ludy_projects.project_task pt
        JOIN ludy_kernel.task t
          ON t.org_id = pt.org_id
         AND t.id = pt.task_id
        WHERE pt.org_id = ${ctx.orgId}::uuid
          AND pt.project_id = ANY(${projectIds}::uuid[])
        GROUP BY pt.project_id`.execute(ctx.trx),
      sql<{ project_id: string; slipping_milestones: number }>`
        SELECT
          pm.project_id,
          pg_catalog.count(*)::int AS slipping_milestones
        FROM ludy_projects.project_milestone pm
        WHERE pm.org_id = ${ctx.orgId}::uuid
          AND pm.project_id = ANY(${projectIds}::uuid[])
          AND pm.status NOT IN ('completed', 'archived')
          AND pm.target_on IS NOT NULL
          AND pm.target_on < ${asOfDate}::date
        GROUP BY pm.project_id`.execute(ctx.trx),
      loadProjectBudgetSummariesBatch(ctx.trx, ctx.orgId, page),
    ]);

    const taskStatsByProject = new Map(taskStatsRes.rows.map((r) => [r.project_id, r]));
    const slippingMilestonesByProject = new Map(
      slippingMilestonesRes.rows.map((r) => [r.project_id, r.slipping_milestones]),
    );

    const projects: ProjectsOkrLinkedProject[] = page.map((p) => {
      const stats = taskStatsByProject.get(p.id);
      const totalTasks = stats?.total_tasks ?? 0;
      const completedTasks = stats?.completed_tasks ?? 0;
      const overdueTasks = stats?.overdue_tasks ?? 0;
      const slippingMilestones = slippingMilestonesByProject.get(p.id) ?? 0;
      const completionPct = computeCompletionPct(completedTasks, totalTasks);
      const budgetStatus: ProjectBudgetStatus = budgetMap.get(p.id)?.status ?? 'none';
      const sources: ProjectsOkrLinkSource[] = [
        ...(p.hasDirect ? (['direct'] as const) : []),
        ...(p.hasGoal ? (['goal'] as const) : []),
      ];

      return {
        projectId: p.id,
        name: p.name,
        status: p.status,
        visibility: p.visibility,
        healthStatus: p.health_status,
        hrOkrObjectiveId: p.hrOkrObjectiveId,
        hrOkrKeyResultId: p.hrOkrKeyResultId,
        sources,
        completedTasks,
        totalTasks,
        overdueTasks,
        slippingMilestones,
        completionPct,
        targetOn: p.target_on,
        budgetStatus,
        isSlipping: isProjectSlipping({
          status: p.status,
          healthStatus: p.health_status,
          overdueTasks,
          slippingMilestones,
          budgetStatus,
          targetOn: p.target_on,
          asOfDate,
        }),
      };
    });

    return { asOfDate, goalsEnabled, projects, truncated };
  },
});
