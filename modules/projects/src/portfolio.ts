// SPDX-License-Identifier: AGPL-3.0-only
// Cross-Project Portfolio Overview query (Wave 17E Slice 1, Refs #8341).
// Runs strictly under caller RLS (org_id + #2604 private-project visibility + le_scope task visibility)
// with batched zero-N+1 SQL aggregations, derived schedule spans, and decimal.js budget burn summaries.
import { Decimal } from '@ludy/l10n-vn';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  PROJECT_LIST_LIMIT,
  PROJECT_PORTFOLIO_BRIEF_OKR_LIMIT,
  PROJECT_PORTFOLIO_BRIEF_OVERLOADED_LIMIT,
  PROJECT_PORTFOLIO_BRIEF_RISKY_LIMIT,
  vietnamToday,
  zProjectPortfolioOverviewInput,
  type ProjectBillingMode,
  type ProjectBudgetCurrency,
  type ProjectHealthStatus,
  type ProjectMarginSummary,
  type ProjectMilestoneStatus,
  type ProjectPortfolioBriefAtRiskOkr,
  type ProjectPortfolioBriefCounts,
  type ProjectPortfolioBriefOverloadedMember,
  type ProjectPortfolioBriefProjectSummary,
  type ProjectPortfolioItem,
  type ProjectPortfolioMilestone,
  type ProjectPortfolioOverviewInput,
  type ProjectPortfolioOverviewResult,
  type ProjectPortfolioOwnerOption,
  type ProjectPortfolioOwnerWorkload,
  type ProjectStatus,
  type ProjectVisibility,
} from '@ludy/kernel-contract';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import {
  computeProjectMetaFieldRollups,
  loadOrgMetaFields,
  loadProjectMetaFieldValuesMap,
} from './meta-fields.ts';
import { loadHrAlignmentResolver } from './okr-bridge.ts';
import {
  READERS,
  canManageProject,
  canWriteProject,
  loadProjectBudgetSummariesBatch,
  loadProjectMarginSummariesBatch,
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

export interface ProjectPortfolioExecutiveBriefInputs {
  asOfDate: string;
  counts: ProjectPortfolioBriefCounts;
  attentionProjects: ProjectPortfolioBriefProjectSummary[];
  overloadedMembers: ProjectPortfolioBriefOverloadedMember[];
  atRiskOkrs?: ProjectPortfolioBriefAtRiskOkr[] | undefined;
  includesPrivateProjects: boolean;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  canWrite: boolean;
  truncated: boolean;
}

async function loadPortfolioOverviewData(
  ctx: QueryContext,
  input: ProjectPortfolioOverviewInput,
  asOfDate: string,
): Promise<ProjectPortfolioOverviewResult> {
  const userId = userOf(ctx.actor);
  const canWrite = ctx.role !== null && ctx.role !== 'viewer';

    const metaFields = await loadOrgMetaFields(ctx.trx, ctx.orgId, false);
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
      metaFields,
      metaFieldRollups: [],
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
        'p.hr_okr_objective_id',
        'p.hr_okr_key_result_id',
        'p.billing_mode',
        'p.budget_amount',
        'p.budget_currency',
        'p.budget_hours',
        'p.default_hourly_cost_rate',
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

    if (input.hrOkrObjectiveId !== undefined) {
      q = q.where('p.hr_okr_objective_id', '=', input.hrOkrObjectiveId);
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

    const [taskStatsRes, milestoneRows, budgetMap, marginMap, workloadRes, metaValuesByProject, resolveHrAlignment] = await Promise.all([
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
      // Batched decimal.js cost & margin summaries (only for managers who can read internal costs).
      (() => {
        const manageable = page.filter((r) => canManageProject(ctx.role, userId, r.owner_user_id));
        if (manageable.length === 0) return Promise.resolve(new Map<string, ProjectMarginSummary>());
        return loadProjectMarginSummariesBatch(
          ctx.trx,
          ctx.orgId,
          manageable.map((r) => ({
            id: r.id,
            budget_amount: r.budget_amount,
            budget_currency: r.budget_currency as ProjectBudgetCurrency,
            default_hourly_cost_rate: r.default_hourly_cost_rate,
          })),
        );
      })(),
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
      loadProjectMetaFieldValuesMap(ctx.trx, ctx.orgId, projectIds),
      loadHrAlignmentResolver(ctx, page),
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
      const canManage = canManageProject(ctx.role, userId, r.owner_user_id);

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
        hrOkrObjectiveId: r.hr_okr_objective_id,
        hrOkrKeyResultId: r.hr_okr_key_result_id,
        hrAlignment: resolveHrAlignment(r),
        totalTasks,
        completedTasks,
        inProgressTasks,
        overdueTasks,
        completionPct,
        milestones: milestonesByProject.get(r.id) ?? [],
        budgetSummary: budgetMap.get(r.id) ?? null,
        marginSummary: canManage ? (marginMap.get(r.id) ?? null) : null,
        metaFieldValues: metaValuesByProject.get(r.id) ?? [],
        canManage,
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
      metaFields,
      metaFieldRollups: computeProjectMetaFieldRollups(metaFields, metaValuesByProject),
      canWrite,
      truncated,
    };
}

export const projectsPortfolioOverview = defineQuery({
  name: 'projects.portfolio.overview',
  input: zProjectPortfolioOverviewInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectPortfolioOverviewResult> => {
    const asOfDate = vietnamToday(new Date());
    return loadPortfolioOverviewData(ctx, input, asOfDate);
  },
});

function attentionSeverity(
  project: ProjectPortfolioItem,
  hasSlippingMilestone: boolean,
): number {
  if (project.healthStatus === 'off_track') return 3;
  if (project.healthStatus === 'at_risk') return 2;
  if (
    project.overdueTasks > 0 ||
    hasSlippingMilestone ||
    project.budgetSummary?.status === 'over_100' ||
    project.budgetSummary?.status === 'warning_80'
  ) {
    return 1;
  }
  return 0;
}

const zProjectPortfolioExecutiveBriefInputsQueryInput = z.strictObject({
  includeArchived: z.boolean().optional(),
});

export const projectsPortfolioExecutiveBriefInputs = defineQuery({
  name: 'projects.portfolio.executive_brief_inputs',
  input: zProjectPortfolioExecutiveBriefInputsQueryInput,
  access: READERS,
  handler: async (
    ctx: QueryContext,
    input: { includeArchived?: boolean | undefined },
  ): Promise<ProjectPortfolioExecutiveBriefInputs> => {
    userOf(ctx.actor);

    const { rows: metaRows } = await sql<{
      today_vn: string;
      ai_stopped: boolean;
      budget_spent: boolean;
    }>`
      SELECT
        pg_catalog.to_char((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD') AS today_vn,
        (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
             WHERE k.org_id = ${ctx.orgId}::uuid
               AND k.released_at IS NULL
               AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'projects'))
          )
        ) AS ai_stopped,
        ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'projects', NULL::uuid) AS budget_spent`.execute(ctx.trx);

    const meta = metaRows[0];
    const asOfDate = meta?.today_vn ?? vietnamToday(new Date());
    const aiAllowed = ctx.role !== null && ctx.role !== 'viewer';
    const aiStopped = meta?.ai_stopped === true;
    const aiBudgetSpent = meta?.budget_spent === true;

    const overview = await loadPortfolioOverviewData(
      ctx,
      input.includeArchived ? { includeArchived: true } : {},
      asOfDate,
    );

    let slippingMilestoneCount = 0;
    const rankedCandidates: Array<{
      severity: number;
      summary: ProjectPortfolioBriefProjectSummary;
    }> = [];
    const okrGroups = new Map<
      string,
      {
        objectiveId: string;
        title: string;
        quarter: string;
        totalLinkedProjectCount: number;
        slippingProjectCount: number;
        overdueTasks: number;
        slippingMilestones: number;
        completionPctSum: number;
      }
    >();

    for (const project of overview.projects) {
      const slippingMilestones = project.milestones.filter(
        (m): m is ProjectPortfolioMilestone & { dueOn: string } =>
          m.status !== 'completed' && m.status !== 'archived' && m.dueOn !== null && m.dueOn < asOfDate,
      );
      slippingMilestoneCount += slippingMilestones.length;
      const earliestSlipping = slippingMilestones[0] ?? null;

      if (
        project.status !== 'archived' &&
        project.hrAlignment?.accessible &&
        project.hrAlignment.scope === 'company' &&
        project.hrAlignment.objectiveId !== null &&
        project.hrAlignment.objectiveTitle !== null
      ) {
        const isOkrProjectSlipping =
          project.status !== 'done' &&
          (project.healthStatus === 'at_risk' ||
            project.healthStatus === 'off_track' ||
            project.overdueTasks > 0 ||
            slippingMilestones.length > 0 ||
            project.budgetSummary?.status === 'warning_80' ||
            project.budgetSummary?.status === 'over_100' ||
            (project.targetOn !== null && project.targetOn < asOfDate));
        const objId = project.hrAlignment.objectiveId;
        const existing = okrGroups.get(objId) ?? {
          objectiveId: objId,
          title: project.hrAlignment.objectiveTitle,
          quarter: project.hrAlignment.quarter ?? '',
          totalLinkedProjectCount: 0,
          slippingProjectCount: 0,
          overdueTasks: 0,
          slippingMilestones: 0,
          completionPctSum: 0,
        };
        existing.totalLinkedProjectCount += 1;
        existing.completionPctSum += project.completionPct;
        if (isOkrProjectSlipping) {
          existing.slippingProjectCount += 1;
          existing.overdueTasks += project.overdueTasks;
          existing.slippingMilestones += slippingMilestones.length;
        }
        okrGroups.set(objId, existing);
      }

      const severity = attentionSeverity(project, earliestSlipping !== null);
      if (severity > 0) {
        const effectiveTargetOn = project.targetOn ?? project.derivedTargetOn;
        const budgetSummary = project.budgetSummary;
        let budgetBurnPct: string | null = null;
        if (budgetSummary?.hasBudget) {
          const mBurn = budgetSummary.burnPct;
          const hBurn = budgetSummary.hoursBurnPct;
          if (mBurn !== null && hBurn !== null) {
            budgetBurnPct = new Decimal(hBurn).gt(new Decimal(mBurn)) ? hBurn : mBurn;
          } else {
            budgetBurnPct = mBurn ?? hBurn ?? null;
          }
        }
        rankedCandidates.push({
          severity,
          summary: {
            projectId: project.id,
            name: project.name,
            healthStatus: project.healthStatus,
            overdueTasks: project.overdueTasks,
            completionPct: project.completionPct,
            targetOn: project.targetOn,
            effectiveTargetOn,
            nextSlippingMilestone: earliestSlipping
              ? {
                  id: earliestSlipping.id,
                  name: earliestSlipping.name,
                  dueOn: earliestSlipping.dueOn,
                }
              : null,
            budgetBurnPct,
          },
        });
      }
    }

    rankedCandidates.sort((a, b) => {
      if (b.severity !== a.severity) return b.severity - a.severity;
      if (b.summary.overdueTasks !== a.summary.overdueTasks) {
        return b.summary.overdueTasks - a.summary.overdueTasks;
      }
      const aTarget = a.summary.effectiveTargetOn ?? '9999-12-31';
      const bTarget = b.summary.effectiveTargetOn ?? '9999-12-31';
      if (aTarget !== bTarget) return aTarget.localeCompare(bTarget);
      return a.summary.name.localeCompare(b.summary.name);
    });

    const attentionProjects = rankedCandidates
      .slice(0, PROJECT_PORTFOLIO_BRIEF_RISKY_LIMIT)
      .map((item) => item.summary);

    const overloadedMembers: ProjectPortfolioBriefOverloadedMember[] = overview.workload
      .filter((m) => m.overdueTaskCount > 0 || m.activeTaskCount > 0)
      .slice(0, PROJECT_PORTFOLIO_BRIEF_OVERLOADED_LIMIT)
      .map((m) => ({
        userId: m.userId,
        displayName: m.displayName?.trim() || m.email?.trim() || m.userId.slice(0, 8),
        openTasks: m.activeTaskCount,
        overdueTasks: m.overdueTaskCount,
      }));

    const atRiskOkrs: ProjectPortfolioBriefAtRiskOkr[] = Array.from(okrGroups.values())
      .filter((g) => g.slippingProjectCount > 0)
      .sort(
        (a, b) =>
          b.slippingProjectCount - a.slippingProjectCount ||
          b.overdueTasks - a.overdueTasks ||
          b.slippingMilestones - a.slippingMilestones ||
          a.title.localeCompare(b.title) ||
          a.objectiveId.localeCompare(b.objectiveId),
      )
      .slice(0, PROJECT_PORTFOLIO_BRIEF_OKR_LIMIT)
      .map((g) => ({
        objectiveId: g.objectiveId,
        title: g.title,
        quarter: g.quarter,
        slippingProjectCount: g.slippingProjectCount,
        totalLinkedProjectCount: g.totalLinkedProjectCount,
        overdueTasks: g.overdueTasks,
        slippingMilestones: g.slippingMilestones,
        avgDeliveryPct: new Decimal(g.completionPctSum)
          .div(g.totalLinkedProjectCount)
          .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
          .toNumber(),
      }));

    return {
      asOfDate,
      counts: {
        totalProjects: overview.totals.projectCount,
        onTrackCount: overview.totals.onTrackCount,
        atRiskCount: overview.totals.atRiskCount,
        offTrackCount: overview.totals.offTrackCount,
        unsetHealthCount: overview.totals.unsetHealthCount,
        totalOverdueTasks: overview.totals.overdueTasks,
        slippingMilestoneCount,
      },
      attentionProjects,
      overloadedMembers,
      atRiskOkrs,
      includesPrivateProjects: overview.projects.some((p) => p.visibility === 'private'),
      aiAllowed,
      aiStopped,
      aiBudgetSpent,
      canWrite: overview.canWrite,
      truncated: overview.truncated,
    };
  },
});
