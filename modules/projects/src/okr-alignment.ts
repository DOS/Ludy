// SPDX-License-Identifier: AGPL-3.0-only
// Wave 27 Slice 1 (#9636, Refs #9635): caller-RLS reverse lookup of projects aligned to Company OKRs.
// Runs strictly under the caller's ludy_tenant RLS (#2604 project_visibility + le_scope task visibility)
// with zero SECURITY DEFINER bypass and zero private-project existence oracle.
import { Decimal } from '@ludy/l10n-vn';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  PROJECT_OKR_RISK_BRIEF_OKRS_MAX,
  PROJECT_OKR_RISK_BRIEF_PROJECTS_PER_OKR_MAX,
  PROJECTS_OKR_LINKED_PROJECTS_LIMIT,
  vietnamToday,
  zId,
  zProjectsOkrLinkedProjectsAsk,
  type ProjectBillingMode,
  type ProjectBudgetCurrency,
  type ProjectBudgetStatus,
  type ProjectHealthStatus,
  type ProjectOkrRiskBriefCounts,
  type ProjectOkrRiskBriefOkrFact,
  type ProjectOkrRiskBriefProjectFact,
  type ProjectStatus,
  type ProjectVisibility,
  type ProjectsOkrLinkSource,
  type ProjectsOkrLinkTarget,
  type ProjectsOkrLinkedProject,
  type ProjectsOkrLinkedProjectsResult,
} from '@ludy/kernel-contract';
import { defineQuery } from '@ludy/kernel-runtime';
import { readProjectsGoalsEnabled } from './goals.ts';
import { fetchHrOkrAlignment } from './okr-bridge.ts';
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
  links: ProjectsOkrLinkTarget[];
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
    // Group per visible project in SQL (GROUP BY p.id) BEFORE applying LIMIT so projects with many
    // goal/milestone/task links never crowd out later projects or skew the truncated flag, while
    // preserving every distinct (objectiveId, keyResultId) pair aligned via goals.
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
      goal_link_pairs: string[];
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

          const { rows } = await sql<GoalLinkedProjectRow>`
            SELECT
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
              pg_catalog.array_agg(
                DISTINCT (
                  COALESCE(g.hr_okr_objective_id::text, '') || '|' || COALESCE(g.hr_okr_key_result_id::text, '')
                )
              ) AS goal_link_pairs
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
            GROUP BY p.org_id, p.id
            ORDER BY p.target_on ASC NULLS LAST, p.updated_at DESC, p.id DESC
            LIMIT ${fetchLimit}`.execute(ctx.trx);
          return rows;
        })()
      : Promise.resolve([]);

    const [directRows, goalRows] = await Promise.all([directRowsPromise, goalRowsPromise]);

    const keyResultIdSet = new Set(keyResultIds);
    const parseGoalPairs = (pairs: readonly string[] | undefined): ProjectsOkrLinkTarget[] => {
      const out: ProjectsOkrLinkTarget[] = [];
      for (const raw of pairs ?? []) {
        const sep = raw.indexOf('|');
        if (sep < 0) continue;
        const objPart = raw.slice(0, sep);
        const krPart = raw.slice(sep + 1);
        const objectiveId = objPart.length > 0 ? objPart : null;
        const keyResultId = krPart.length > 0 ? krPart : null;
        if (objectiveId !== null || keyResultId !== null) {
          out.push({ objectiveId, keyResultId, source: 'goal' });
        }
      }
      // Prefer a goal link matching a requested keyResultId first for legacy single-pair consumers.
      out.sort((a, b) => {
        const aMatch = a.keyResultId !== null && keyResultIdSet.has(a.keyResultId) ? 0 : 1;
        const bMatch = b.keyResultId !== null && keyResultIdSet.has(b.keyResultId) ? 0 : 1;
        if (aMatch !== bMatch) return aMatch - bMatch;
        return (a.objectiveId ?? '').localeCompare(b.objectiveId ?? '') || (a.keyResultId ?? '').localeCompare(b.keyResultId ?? '');
      });
      return out;
    };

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
        links: [
          {
            objectiveId: r.hr_okr_objective_id,
            keyResultId: r.hr_okr_key_result_id,
            source: 'direct',
          },
        ],
        hasDirect: true,
        hasGoal: false,
      });
    }

    for (const r of goalRows) {
      const goalLinks = parseGoalPairs(r.goal_link_pairs);
      const existing = byProjectId.get(r.id);
      if (existing) {
        existing.hasGoal = true;
        for (const link of goalLinks) {
          existing.links.push(link);
        }
      } else {
        const primary = goalLinks[0] ?? { objectiveId: null, keyResultId: null, source: 'goal' as const };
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
          hrOkrObjectiveId: primary.objectiveId,
          hrOkrKeyResultId: primary.keyResultId,
          links: goalLinks.length > 0 ? goalLinks : [primary],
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
        links: p.links,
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

export interface ProjectOkrRiskBriefInputs {
  asOfDate: string;
  quarter: string | null;
  hrAvailable: boolean;
  counts: ProjectOkrRiskBriefCounts;
  atRiskOkrs: ProjectOkrRiskBriefOkrFact[];
  includesPrivateProjects: boolean;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  truncated: boolean;
}

const zProjectOkrRiskBriefInputsAsk = z.strictObject({
  quarter: z.string().regex(/^\d{4}-Q[1-4]$/).optional(),
  objectiveId: zId.optional(),
});

function formatGapDecimal(value: InstanceType<typeof Decimal>): string {
  const rounded = value.abs().toDecimalPlaces(1, Decimal.ROUND_HALF_UP);
  return rounded.isInteger() ? rounded.toFixed(0) : rounded.toString();
}

export const projectsOkrRiskBriefInputs = defineQuery({
  name: 'projects.okr.risk_brief_inputs',
  input: zProjectOkrRiskBriefInputsAsk,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectOkrRiskBriefInputs> => {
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
    const quarter = input.quarter ?? null;

    const emptyCounts: ProjectOkrRiskBriefCounts = {
      totalObjectives: 0,
      atRiskObjectives: 0,
      linkedProjects: 0,
      slippingProjects: 0,
      overdueTasks: 0,
      slippingMilestones: 0,
      budgetAlertProjects: 0,
    };

    const { hrAvailable, objectives } = await fetchHrOkrAlignment(ctx, {
      includeArchived: false,
      ...(input.quarter ? { quarter: input.quarter } : {}),
      ...(input.objectiveId ? { objectiveIds: [input.objectiveId] } : {}),
    });

    if (!hrAvailable) {
      return {
        asOfDate,
        quarter,
        hrAvailable: false,
        counts: emptyCounts,
        atRiskOkrs: [],
        includesPrivateProjects: false,
        aiAllowed,
        aiStopped,
        aiBudgetSpent,
        truncated: false,
      };
    }

    const targetObjectives = objectives.filter((obj) => {
      if (obj.status === 'completed' || obj.status === 'archived') return false;
      if (input.objectiveId) return obj.id === input.objectiveId;
      return obj.scope === 'company';
    });

    if (targetObjectives.length === 0) {
      return {
        asOfDate,
        quarter,
        hrAvailable: true,
        counts: emptyCounts,
        atRiskOkrs: [],
        includesPrivateProjects: false,
        aiAllowed,
        aiStopped,
        aiBudgetSpent,
        truncated: false,
      };
    }

    const targetObjectiveIds = targetObjectives.map((obj) => obj.id);
    const goalsEnabled = await readProjectsGoalsEnabled(ctx.trx, ctx.orgId);
    // Scan up to 200 linked projects org-wide (matching hr.okr.alignment_options / projects.today caps)
    // and prioritize off_track/at_risk projects first so slipping workstreams are never crowded out.
    const scanLimit = 200;
    const fetchLimit = scanLimit + 1;

    const directRowsPromise = ctx.trx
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
      ])
      .where('p.org_id', '=', ctx.orgId)
      .where('p.is_template', '=', false)
      .where('p.status', '<>', 'archived')
      .where('p.hr_okr_objective_id', 'in', targetObjectiveIds)
      .orderBy(sql`CASE p.health_status WHEN 'off_track' THEN 0 WHEN 'at_risk' THEN 1 ELSE 2 END ASC`)
      .orderBy(sql`p.target_on ASC NULLS LAST`)
      .orderBy('p.updated_at', 'desc')
      .orderBy('p.id', 'desc')
      .limit(fetchLimit)
      .execute();

    interface GoalOkrProjectRow {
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
      goal_hr_okr_objective_id: string;
    }

    const goalRowsPromise: Promise<GoalOkrProjectRow[]> = goalsEnabled
      ? sql<GoalOkrProjectRow>`
          SELECT *
          FROM (
            SELECT DISTINCT ON (p.id, g.hr_okr_objective_id)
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
              g.hr_okr_objective_id AS goal_hr_okr_objective_id
            FROM ludy_projects.project p
            JOIN ludy_projects.project_goal_link gl
              ON gl.org_id = p.org_id
             AND gl.project_id = p.id
            JOIN ludy_projects.project_goal g
              ON g.org_id = gl.org_id
             AND g.id = gl.goal_id
            WHERE p.org_id = ${ctx.orgId}::uuid
              AND NOT p.is_template
              AND p.status <> 'archived'
              AND g.status <> 'archived'
              AND g.hr_okr_objective_id = ANY(${targetObjectiveIds}::uuid[])
            ORDER BY p.id, g.hr_okr_objective_id, g.updated_at DESC
          ) dedup
          ORDER BY CASE dedup.health_status WHEN 'off_track' THEN 0 WHEN 'at_risk' THEN 1 ELSE 2 END ASC, dedup.target_on ASC NULLS LAST, dedup.updated_at DESC, dedup.id DESC
          LIMIT ${fetchLimit}`.execute(ctx.trx).then((res) => res.rows)
      : Promise.resolve([]);

    const [directRows, goalRows] = await Promise.all([directRowsPromise, goalRowsPromise]);

    interface UniqueProjectMeta {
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
    }

    const projectById = new Map<string, UniqueProjectMeta>();
    const projectIdsByObjective = new Map<string, Set<string>>();

    const recordLink = (objectiveId: string, row: UniqueProjectMeta) => {
      if (!projectById.has(row.id)) projectById.set(row.id, row);
      const set = projectIdsByObjective.get(objectiveId) ?? new Set<string>();
      set.add(row.id);
      projectIdsByObjective.set(objectiveId, set);
    };

    for (const r of directRows.slice(0, scanLimit)) {
      if (!r.hr_okr_objective_id) continue;
      recordLink(r.hr_okr_objective_id, {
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
      });
    }
    for (const r of goalRows.slice(0, scanLimit)) {
      recordLink(r.goal_hr_okr_objective_id, {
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
      });
    }

    const allUniqueProjects = Array.from(projectById.values());
    const projectsTruncated =
      directRows.length > scanLimit ||
      goalRows.length > scanLimit;

    if (allUniqueProjects.length === 0) {
      return {
        asOfDate,
        quarter,
        hrAvailable: true,
        counts: { ...emptyCounts, totalObjectives: targetObjectives.length },
        atRiskOkrs: [],
        includesPrivateProjects: false,
        aiAllowed,
        aiStopped,
        aiBudgetSpent,
        truncated: false,
      };
    }

    const projectIds = allUniqueProjects.map((p) => p.id);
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
      loadProjectBudgetSummariesBatch(ctx.trx, ctx.orgId, allUniqueProjects),
    ]);

    const taskStatsByProject = new Map(taskStatsRes.rows.map((r) => [r.project_id, r]));
    const slippingMilestonesByProject = new Map(
      slippingMilestonesRes.rows.map((r) => [r.project_id, r.slipping_milestones]),
    );

    const projectFactById = new Map<string, ProjectOkrRiskBriefProjectFact>();
    let totalSlippingProjects = 0;
    let totalOverdueTasks = 0;
    let totalSlippingMilestones = 0;
    let totalBudgetAlertProjects = 0;

    for (const p of allUniqueProjects) {
      const stats = taskStatsByProject.get(p.id);
      const totalTasks = stats?.total_tasks ?? 0;
      const completedTasks = stats?.completed_tasks ?? 0;
      const overdueTasks = stats?.overdue_tasks ?? 0;
      const slippingMilestones = slippingMilestonesByProject.get(p.id) ?? 0;
      const completionPct = computeCompletionPct(completedTasks, totalTasks);
      const budgetStatus: ProjectBudgetStatus = budgetMap.get(p.id)?.status ?? 'none';
      const isSlipping = isProjectSlipping({
        status: p.status,
        healthStatus: p.health_status,
        overdueTasks,
        slippingMilestones,
        budgetStatus,
        targetOn: p.target_on,
        asOfDate,
      });

      if (isSlipping) totalSlippingProjects += 1;
      if (p.status !== 'done') {
        totalOverdueTasks += overdueTasks;
        totalSlippingMilestones += slippingMilestones;
        if (budgetStatus === 'warning_80' || budgetStatus === 'over_100') {
          totalBudgetAlertProjects += 1;
        }
      }

      projectFactById.set(p.id, {
        projectId: p.id,
        name: p.name,
        healthStatus: p.health_status,
        completionPct,
        overdueTasks,
        slippingMilestones,
        budgetStatus,
        targetOn: p.target_on,
        isSlipping,
      });
    }

    const allAtRiskOkrs: ProjectOkrRiskBriefOkrFact[] = [];
    for (const obj of targetObjectives) {
      const linkedIds = Array.from(projectIdsByObjective.get(obj.id) ?? []);
      const linkedFacts = linkedIds
        .map((id) => projectFactById.get(id))
        .filter((f): f is ProjectOkrRiskBriefProjectFact => f !== undefined);
      if (linkedFacts.length === 0) continue;

      const slippingFacts = linkedFacts
        .filter((f) => f.isSlipping)
        .sort(
          (a, b) =>
            (b.healthStatus === 'off_track' ? 2 : b.healthStatus === 'at_risk' ? 1 : 0) -
              (a.healthStatus === 'off_track' ? 2 : a.healthStatus === 'at_risk' ? 1 : 0) ||
            b.overdueTasks - a.overdueTasks ||
            b.slippingMilestones - a.slippingMilestones ||
            a.name.localeCompare(b.name),
        );

      if (slippingFacts.length === 0) continue;

      const completionSum = linkedFacts.reduce((sum, f) => sum + f.completionPct, 0);
      const avgDeliveryDec = new Decimal(completionSum)
        .div(linkedFacts.length)
        .toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
      const avgDeliveryPct = Math.min(100, Math.max(0, avgDeliveryDec.toNumber()));
      const krProgressDec = new Decimal(obj.progressPct);
      const diffDec = avgDeliveryDec.minus(krProgressDec);

      const overdueTaskCount = linkedFacts.reduce((sum, f) => sum + f.overdueTasks, 0);
      const slippingMilestoneCount = linkedFacts.reduce((sum, f) => sum + f.slippingMilestones, 0);
      const budgetAlertCount = linkedFacts.filter(
        (f) => f.budgetStatus === 'warning_80' || f.budgetStatus === 'over_100',
      ).length;

      allAtRiskOkrs.push({
        objectiveId: obj.id,
        title: obj.title,
        quarter: obj.quarter,
        scope: obj.scope,
        krProgressPct: obj.progressPct,
        avgDeliveryPct,
        progressGapPct: formatGapDecimal(diffDec),
        deliveryLaggingBehindKr: avgDeliveryDec.lt(krProgressDec),
        linkedProjectCount: linkedFacts.length,
        slippingProjectCount: slippingFacts.length,
        overdueTaskCount,
        slippingMilestoneCount,
        budgetAlertCount,
        slippingProjects: slippingFacts.slice(0, PROJECT_OKR_RISK_BRIEF_PROJECTS_PER_OKR_MAX),
      });
    }

    allAtRiskOkrs.sort(
      (a, b) =>
        b.slippingProjectCount - a.slippingProjectCount ||
        b.overdueTaskCount - a.overdueTaskCount ||
        b.slippingMilestoneCount - a.slippingMilestoneCount ||
        b.budgetAlertCount - a.budgetAlertCount ||
        a.title.localeCompare(b.title) ||
        a.objectiveId.localeCompare(b.objectiveId),
    );

    const okrsTruncated = allAtRiskOkrs.length > PROJECT_OKR_RISK_BRIEF_OKRS_MAX;
    const atRiskOkrs = allAtRiskOkrs.slice(0, PROJECT_OKR_RISK_BRIEF_OKRS_MAX);

    return {
      asOfDate,
      quarter,
      hrAvailable: true,
      counts: {
        totalObjectives: targetObjectives.length,
        atRiskObjectives: allAtRiskOkrs.length,
        linkedProjects: allUniqueProjects.length,
        slippingProjects: totalSlippingProjects,
        overdueTasks: totalOverdueTasks,
        slippingMilestones: totalSlippingMilestones,
        budgetAlertProjects: totalBudgetAlertProjects,
      },
      atRiskOkrs,
      includesPrivateProjects: allUniqueProjects.some((p) => p.visibility === 'private'),
      aiAllowed,
      aiStopped,
      aiBudgetSpent,
      truncated: projectsTruncated || okrsTruncated,
    };
  },
});
