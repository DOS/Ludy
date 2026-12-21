// SPDX-License-Identifier: AGPL-3.0-only
// Cross-Project Portfolio Overview query (Wave 17E Slice 1, Refs #8341).
// Runs strictly under caller RLS (org_id + #2604 private-project visibility + le_scope task visibility)
// with batched zero-N+1 SQL aggregations, derived schedule spans, and decimal.js budget burn summaries.
import { Decimal, computeProjectMilestoneBillingSummary, money } from '@ludy/l10n-vn';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  PROJECT_CASH_GAP_BRIEF_MILESTONES_MAX,
  PROJECT_CASH_GAP_BRIEF_PROJECTS_MAX,
  PROJECT_LIST_LIMIT,
  PROJECT_PORTFOLIO_BRIEF_OKR_LIMIT,
  PROJECT_PORTFOLIO_BRIEF_OVERLOADED_LIMIT,
  PROJECT_PORTFOLIO_BRIEF_RISKY_LIMIT,
  vietnamToday,
  zProjectPortfolioOverviewInput,
  type ProjectBillingMode,
  type ProjectBudgetCurrency,
  type ProjectCashGapBriefCounts,
  type ProjectCashGapBriefMilestoneFact,
  type ProjectCashGapBriefProjectFact,
  type ProjectCashGapMilestoneRiskKind,
  type ProjectHealthStatus,
  type ProjectMarginSummary,
  type ProjectMilestoneBillingCurrencyBucket,
  type ProjectMilestoneBillingStatus,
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
  type ProjectPortfolioRetainerSummary,
  type ProjectRetainerCadence,
  type ProjectRetainerRolloverMode,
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
import { buildPortfolioRetainerSummary, loadActiveRetainerHealthBatch } from './retainer.ts';
import {
  READERS,
  canManageProject,
  canWriteProject,
  formatMilestoneMoneyOutput,
  loadProjectBudgetSummariesBatch,
  loadProjectMarginSummariesBatch,
  loadProjectMilestoneBillingSummariesBatch,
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
      cashLoopByCurrency: [],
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
        'p.retainer_cadence',
        'p.retainer_hours_cap',
        'p.retainer_fee_amount',
        'p.retainer_fee_currency',
        'p.retainer_rollover_mode',
        'p.retainer_rollover_cap_hours',
        'p.retainer_auto_rollover',
        'p.retainer_renewal_on',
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

    const manageableProjectIds = page
      .filter((r) => canManageProject(ctx.role, userId, r.owner_user_id))
      .map((r) => r.id);

    const [
      taskStatsRes,
      milestoneRows,
      budgetMap,
      marginMap,
      milestoneBillingBatch,
      retainerSummaryMap,
      workloadRes,
      metaValuesByProject,
      resolveHrAlignment,
    ] = await Promise.all([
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
      // Batched decimal.js milestone cash-loop billing summaries (manager-only; non-managers receive null/empty).
      loadProjectMilestoneBillingSummariesBatch(ctx.trx, ctx.orgId, manageableProjectIds, asOfDate),
      // Batched decimal.js retainer burn & renewal summaries (manager-only; non-managers receive null).
      (async () => {
        const manageableRetainers = page
          .filter(
            (r) =>
              canManageProject(ctx.role, userId, r.owner_user_id) &&
              r.billing_mode === 'retainer' &&
              r.status !== 'archived',
          )
          .map((r) => ({
            id: r.id,
            retainer_cadence: r.retainer_cadence as ProjectRetainerCadence | null,
            retainer_hours_cap: r.retainer_hours_cap,
            retainer_fee_amount: r.retainer_fee_amount,
            retainer_fee_currency: r.retainer_fee_currency as ProjectBudgetCurrency | null,
            retainer_rollover_mode: r.retainer_rollover_mode as ProjectRetainerRolloverMode,
            retainer_rollover_cap_hours: r.retainer_rollover_cap_hours,
            retainer_auto_rollover: r.retainer_auto_rollover,
            retainer_renewal_on: r.retainer_renewal_on,
          }));
        const out = new Map<string, ProjectPortfolioRetainerSummary>();
        if (manageableRetainers.length === 0) return out;
        const healthBatch = await loadActiveRetainerHealthBatch(ctx.trx, ctx.orgId, manageableRetainers, asOfDate);
        for (const proj of manageableRetainers) {
          const entry = healthBatch.get(proj.id);
          if (entry) {
            out.set(proj.id, buildPortfolioRetainerSummary(proj, entry));
          }
        }
        return out;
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
        milestoneBillingSummary: canManage ? (milestoneBillingBatch.byProject.get(r.id) ?? null) : null,
        retainerSummary: canManage ? (retainerSummaryMap.get(r.id) ?? null) : null,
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
      cashLoopByCurrency: milestoneBillingBatch.portfolioSummary.currencies,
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

const DAY_MS = 86_400_000;
const ACCEPTED_UNBILLED_STALE_DAYS = 7;

function diffLocalDays(fromIso: string, toIso: string): number {
  const fromMs = Date.parse(`${fromIso}T00:00:00.000Z`);
  const toMs = Date.parse(`${toIso}T00:00:00.000Z`);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return 0;
  return Math.max(0, Math.round((toMs - fromMs) / DAY_MS));
}

function milestoneRiskPriority(kinds: readonly ProjectCashGapMilestoneRiskKind[]): number {
  if (kinds.includes('billing_overdue')) return 3;
  if (kinds.includes('accepted_unbilled_stale')) return 2;
  return 1;
}

export interface ProjectCashGapBriefInputs {
  asOfDate: string;
  counts: ProjectCashGapBriefCounts;
  cashLoopByCurrency: ProjectMilestoneBillingCurrencyBucket[];
  atRiskProjects: ProjectCashGapBriefProjectFact[];
  riskMilestones: ProjectCashGapBriefMilestoneFact[];
  includesPrivateProjects: boolean;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  truncated: boolean;
}

const zProjectCashGapBriefInputsQueryInput = z.strictObject({
  includeArchived: z.boolean().optional(),
});

export const projectsCashGapBriefInputs = defineQuery({
  name: 'projects.cash_gap.brief_inputs',
  input: zProjectCashGapBriefInputsQueryInput,
  access: READERS,
  handler: async (
    ctx: QueryContext,
    input: { includeArchived?: boolean | undefined },
  ): Promise<ProjectCashGapBriefInputs> => {
    const userId = userOf(ctx.actor);

    const { rows: metaRows } = await sql<{
      now_ts: Date | string;
      today_vn: string;
      ai_stopped: boolean;
      budget_spent: boolean;
    }>`
      SELECT
        pg_catalog.now() AS now_ts,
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
    const nowDate = meta?.now_ts ? new Date(meta.now_ts) : new Date();
    const nowMs = nowDate.getTime();
    const asOfDate = meta?.today_vn ?? vietnamToday(nowDate);
    const aiAllowed = ctx.role !== null && ctx.role !== 'viewer';
    const aiStopped = meta?.ai_stopped === true;
    const aiBudgetSpent = meta?.budget_spent === true;

    const emptyInputs = (truncated = false): ProjectCashGapBriefInputs => ({
      asOfDate,
      counts: {
        manageableProjectsWithBillable: 0,
        atRiskProjects: 0,
        totalBillableMilestones: 0,
        pendingAcceptanceMilestones: 0,
        billingOverdueMilestones: 0,
        acceptedStaleMilestones: 0,
      },
      cashLoopByCurrency: [],
      atRiskProjects: [],
      riskMilestones: [],
      includesPrivateProjects: false,
      aiAllowed,
      aiStopped,
      aiBudgetSpent,
      truncated,
    });

    // Viewers are never managers and must never receive internal milestone billing telemetry or trigger AI spend.
    if (!aiAllowed) {
      return emptyInputs();
    }

    const isManagerExpr =
      ctx.role === 'owner' || ctx.role === 'admin'
        ? sql<boolean>`TRUE`
        : sql<boolean>`p.owner_user_id = ${userId}::uuid`;

    let projectQuery = ctx.trx
      .selectFrom('ludy_projects.project as p')
      .select(['p.id', 'p.name', 'p.visibility', 'p.owner_user_id'])
      .where('p.org_id', '=', ctx.orgId)
      .where('p.is_template', '=', false)
      .where(isManagerExpr);

    if (input.includeArchived !== true) {
      projectQuery = projectQuery.where('p.status', 'in', [...DEFAULT_ACTIVE_STATUSES]);
    }

    const projectRows = await projectQuery
      .orderBy('p.updated_at', 'desc')
      .orderBy('p.id', 'asc')
      .limit(PROJECT_LIST_LIMIT + 1)
      .execute();

    const projectsTruncated = projectRows.length > PROJECT_LIST_LIMIT;
    const manageableProjects = (projectsTruncated ? projectRows.slice(0, PROJECT_LIST_LIMIT) : projectRows).filter(
      (p) => canManageProject(ctx.role, userId, p.owner_user_id),
    );

    if (manageableProjects.length === 0) {
      return emptyInputs(projectsTruncated);
    }

    const projectById = new Map(manageableProjects.map((p) => [p.id, p]));
    const projectIds = manageableProjects.map((p) => p.id);

    const MILESTONE_BRIEF_FETCH_LIMIT = 2000;
    const [rawMilestoneRows, taskCountRes] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_projects.project_milestone')
        .select([
          'id',
          'project_id',
          'name',
          'status',
          'billable_amount',
          'billing_currency',
          'billing_status',
          'billing_due_on',
          'accepted_at',
          'billed_amount',
          'collected_amount',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', 'in', projectIds)
        .where('status', '<>', 'archived')
        .where('billable_amount', 'is not', null)
        .orderBy(sql`billing_due_on ASC NULLS LAST`)
        .orderBy('id', 'asc')
        .limit(MILESTONE_BRIEF_FETCH_LIMIT + 1)
        .execute(),
      sql<{ milestone_id: string; task_count: number; done_task_count: number }>`
        SELECT
          pt.milestone_id,
          pg_catalog.count(t.id)::int AS task_count,
          pg_catalog.count(t.id) FILTER (WHERE t.status = 'done')::int AS done_task_count
        FROM ludy_projects.project_task pt
        JOIN ludy_kernel.task t
          ON t.org_id = pt.org_id
         AND t.id = pt.task_id
        WHERE pt.org_id = ${ctx.orgId}::uuid
          AND pt.project_id = ANY(${projectIds}::uuid[])
          AND pt.milestone_id IS NOT NULL
        GROUP BY pt.milestone_id`.execute(ctx.trx),
    ]);

    const milestonesTruncated = rawMilestoneRows.length > MILESTONE_BRIEF_FETCH_LIMIT;
    const milestoneRows = milestonesTruncated
      ? rawMilestoneRows.slice(0, MILESTONE_BRIEF_FETCH_LIMIT)
      : rawMilestoneRows;
    const taskCountByMilestone = new Map(taskCountRes.rows.map((r) => [r.milestone_id, r]));
    const acceptedStaleCutoffMs = nowMs - ACCEPTED_UNBILLED_STALE_DAYS * DAY_MS;

    const billingInputsByProject = new Map<
      string,
      Array<{
        status: ProjectMilestoneStatus;
        billableAmount: string | null;
        billingCurrency: ProjectBudgetCurrency;
        billingStatus: ProjectMilestoneBillingStatus;
        billingDueOn: string | null;
        billedAmount: string | null;
        collectedAmount: string | null;
      }>
    >();
    const allBillingInputs: Array<{
      status: ProjectMilestoneStatus;
      billableAmount: string | null;
      billingCurrency: ProjectBudgetCurrency;
      billingStatus: ProjectMilestoneBillingStatus;
      billingDueOn: string | null;
      billedAmount: string | null;
      collectedAmount: string | null;
    }> = [];

    const riskCountByProject = new Map<
      string,
      { pendingAcceptanceCount: number; overdueCount: number; acceptedStaleCount: number; riskMilestoneCount: number }
    >();
    const allRiskMilestones: ProjectCashGapBriefMilestoneFact[] = [];
    let pendingAcceptanceMilestones = 0;
    let billingOverdueMilestones = 0;
    let acceptedStaleMilestones = 0;

    for (const ms of milestoneRows) {
      if (ms.billable_amount === null) continue;
      const billableDec = money(ms.billable_amount);
      if (!billableDec.isFinite() || billableDec.lessThanOrEqualTo(0)) continue;

      const project = projectById.get(ms.project_id);
      if (!project) continue;

      const billingStatus = ms.billing_status as ProjectMilestoneBillingStatus;
      const currency = ms.billing_currency as ProjectBudgetCurrency;
      const status = ms.status as ProjectMilestoneStatus;

      const billingItem = {
        status,
        billableAmount: ms.billable_amount,
        billingCurrency: currency,
        billingStatus,
        billingDueOn: ms.billing_due_on,
        billedAmount: ms.billed_amount,
        collectedAmount: ms.collected_amount,
      };
      allBillingInputs.push(billingItem);
      const projList = billingInputsByProject.get(ms.project_id) ?? [];
      projList.push(billingItem);
      billingInputsByProject.set(ms.project_id, projList);

      const tc = taskCountByMilestone.get(ms.id);
      const taskCount = tc?.task_count ?? 0;
      const doneTaskCount = tc?.done_task_count ?? 0;

      const isPendingAcceptance =
        (status === 'completed' || (taskCount > 0 && doneTaskCount === taskCount)) &&
        (billingStatus === 'none' || billingStatus === 'ready_for_acceptance');
      const isDueOverdue =
        ms.billing_due_on !== null && ms.billing_due_on < asOfDate && billingStatus !== 'collected';
      const acceptedIso = ms.accepted_at !== null ? new Date(ms.accepted_at).toISOString() : null;
      const acceptedMs = acceptedIso !== null ? Date.parse(acceptedIso) : null;
      const isAcceptedStale =
        billingStatus === 'accepted' &&
        acceptedMs !== null &&
        Number.isFinite(acceptedMs) &&
        acceptedMs < acceptedStaleCutoffMs;

      const riskKinds: ProjectCashGapMilestoneRiskKind[] = [];
      if (isDueOverdue) {
        riskKinds.push('billing_overdue');
        billingOverdueMilestones += 1;
      }
      if (isAcceptedStale) {
        riskKinds.push('accepted_unbilled_stale');
        acceptedStaleMilestones += 1;
      }
      if (isPendingAcceptance) {
        riskKinds.push('pending_acceptance');
        pendingAcceptanceMilestones += 1;
      }

      if (riskKinds.length > 0) {
        const billedFormatted = formatMilestoneMoneyOutput(ms.billed_amount) ?? '0.0000';
        const collectedFormatted = formatMilestoneMoneyOutput(ms.collected_amount) ?? '0.0000';
        const billableFormatted = formatMilestoneMoneyOutput(ms.billable_amount) ?? '0.0000';
        const collectedDec = money(collectedFormatted);
        const targetDec =
          (billingStatus === 'invoiced' || billingStatus === 'partially_collected') && ms.billed_amount !== null
            ? money(billedFormatted)
            : billableDec;
        const outstandingDec =
          billingStatus === 'collected'
            ? money('0')
            : targetDec.greaterThan(collectedDec)
              ? targetDec.minus(collectedDec)
              : money('0');
        const outstandingFormatted = outstandingDec.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);

        const daysOverdue =
          isDueOverdue && ms.billing_due_on !== null
            ? Math.max(1, diffLocalDays(ms.billing_due_on, asOfDate))
            : null;

        allRiskMilestones.push({
          milestoneId: ms.id,
          projectId: ms.project_id,
          projectName: project.name,
          milestoneName: ms.name,
          status,
          billingStatus,
          currency,
          billableAmount: billableFormatted,
          billedAmount: billedFormatted,
          collectedAmount: collectedFormatted,
          outstandingAmount: outstandingFormatted,
          billingDueOn: ms.billing_due_on,
          acceptedAt: acceptedIso,
          taskCount,
          doneTaskCount,
          riskKinds,
          daysOverdue,
        });

        const counts = riskCountByProject.get(ms.project_id) ?? {
          pendingAcceptanceCount: 0,
          overdueCount: 0,
          acceptedStaleCount: 0,
          riskMilestoneCount: 0,
        };
        counts.riskMilestoneCount += 1;
        if (isPendingAcceptance) counts.pendingAcceptanceCount += 1;
        if (isDueOverdue) counts.overdueCount += 1;
        if (isAcceptedStale) counts.acceptedStaleCount += 1;
        riskCountByProject.set(ms.project_id, counts);
      }
    }

    const portfolioSummary = computeProjectMilestoneBillingSummary(allBillingInputs, { todayIso: asOfDate });

    allRiskMilestones.sort((a, b) => {
      const pDiff = milestoneRiskPriority(b.riskKinds) - milestoneRiskPriority(a.riskKinds);
      if (pDiff !== 0) return pDiff;
      const daysDiff = (b.daysOverdue ?? -1) - (a.daysOverdue ?? -1);
      if (daysDiff !== 0) return daysDiff;
      const aDue = a.billingDueOn ?? '9999-12-31';
      const bDue = b.billingDueOn ?? '9999-12-31';
      if (aDue !== bDue) return aDue.localeCompare(bDue);
      const outDiff = money(b.outstandingAmount).comparedTo(money(a.outstandingAmount));
      if (outDiff !== 0) return outDiff;
      return a.milestoneId.localeCompare(b.milestoneId);
    });

    const allAtRiskProjects: ProjectCashGapBriefProjectFact[] = [];
    for (const [projectId, items] of billingInputsByProject) {
      const project = projectById.get(projectId);
      if (!project) continue;
      const summary = computeProjectMilestoneBillingSummary(items, { todayIso: asOfDate });
      const riskCounts = riskCountByProject.get(projectId) ?? {
        pendingAcceptanceCount: 0,
        overdueCount: 0,
        acceptedStaleCount: 0,
        riskMilestoneCount: 0,
      };
      const hasCashGap = summary.currencies.some((c) => money(c.cashGapAmount).greaterThan(0));
      if (riskCounts.riskMilestoneCount === 0 && !hasCashGap) continue;
      allAtRiskProjects.push({
        projectId,
        name: project.name,
        currencySummary: summary.currencies,
        pendingAcceptanceCount: riskCounts.pendingAcceptanceCount,
        overdueCount: riskCounts.overdueCount,
        acceptedStaleCount: riskCounts.acceptedStaleCount,
        riskMilestoneCount: riskCounts.riskMilestoneCount,
      });
    }

    allAtRiskProjects.sort(
      (a, b) =>
        b.overdueCount - a.overdueCount ||
        b.acceptedStaleCount - a.acceptedStaleCount ||
        b.pendingAcceptanceCount - a.pendingAcceptanceCount ||
        b.riskMilestoneCount - a.riskMilestoneCount ||
        a.name.localeCompare(b.name) ||
        a.projectId.localeCompare(b.projectId),
    );

    const cappedProjects = allAtRiskProjects.slice(0, PROJECT_CASH_GAP_BRIEF_PROJECTS_MAX);
    const cappedMilestones = allRiskMilestones.slice(0, PROJECT_CASH_GAP_BRIEF_MILESTONES_MAX);
    const includesPrivateProjects = manageableProjects.some(
      (p) => p.visibility === 'private' && billingInputsByProject.has(p.id),
    );

    return {
      asOfDate,
      counts: {
        manageableProjectsWithBillable: billingInputsByProject.size,
        atRiskProjects: allAtRiskProjects.length,
        totalBillableMilestones: portfolioSummary.totalBillableMilestones,
        pendingAcceptanceMilestones,
        billingOverdueMilestones,
        acceptedStaleMilestones,
      },
      cashLoopByCurrency: portfolioSummary.currencies,
      atRiskProjects: cappedProjects,
      riskMilestones: cappedMilestones,
      includesPrivateProjects,
      aiAllowed,
      aiStopped,
      aiBudgetSpent,
      truncated:
        projectsTruncated ||
        milestonesTruncated ||
        allAtRiskProjects.length > PROJECT_CASH_GAP_BRIEF_PROJECTS_MAX ||
        allRiskMilestones.length > PROJECT_CASH_GAP_BRIEF_MILESTONES_MAX,
    };
  },
});
