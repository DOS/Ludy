// SPDX-License-Identifier: AGPL-3.0-only
// Wave 13 Slice 1 (#6619, parent #6617, ADR-0066): Unified Projects Goals / OKR Bridge and org toggle.
// All task/milestone progress rollups and project_goal_link queries run strictly under caller ludy_tenant RLS (#2604);
// optional HR OKR alignment resolves exclusively via ctx.query('hr.okr.alignment_options', ...) with standalone fallback when HR is OFF.
import { sql } from 'kysely';
import { kernelManifest } from '@ludy/kernel';
import {
  PROJECT_AUTOMATION_GOAL_FANOUT_MAX,
  PROJECT_GOAL_CHECKINS_LIMIT,
  PROJECT_GOAL_HEALTHS,
  PROJECT_GOAL_MAX_ACTIVE_CHILDREN,
  PROJECT_GOAL_STALE_DAYS,
  auditValue,
  tableWrite,
  zProjectGoalCheckinInput,
  zProjectGoalCheckinsInput,
  zProjectGoalCreateInput,
  zProjectGoalDeleteInput,
  zProjectGoalLinkInput,
  zProjectGoalListInput,
  zProjectGoalUnlinkInput,
  zProjectGoalUpdateInput,
  zProjectGoalsToggleInput,
  zProjectSettingsGetInput,
  zProjectTaskGoalAlignmentInput,
  type HrOkrAlignmentKeyResult,
  type HrOkrAlignmentObjective,
  type HrOkrAlignmentOptionsAsk,
  type HrOkrAlignmentOptionsResult,
  type ProjectGoalAlignmentBadge,
  type ProjectGoalCheckinItem,
  type ProjectGoalCheckinsResult,
  type ProjectGoalDeleteResult,
  type ProjectGoalHealth,
  type ProjectGoalHrAlignment,
  type ProjectGoalLinkResult,
  type ProjectGoalLinkView,
  type ProjectGoalListResult,
  type ProjectGoalMetricType,
  type ProjectGoalMutateResult,
  type ProjectGoalProgressMode,
  type ProjectGoalStatus,
  type ProjectGoalUnlinkResult,
  type ProjectGoalView,
  type ProjectSettingsResult,
  type ProjectTaskGoalAlignmentResult,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { projectsManifest } from './manifest.ts';
import { loadProjectsAiMeta } from './roadmap.ts';
import {
  MANAGERS,
  READERS,
  WRITERS,
  assertCanManage,
  assertNotArchived,
  assertOrgMembers,
  canManageProject,
  descriptionOf,
  loadProject,
  memberProfilesMap,
  ownerDisplayName,
  taskNotFound,
  userOf,
} from './shared.ts';

type Trx = QueryContext['trx'];

const TABLES = projectsManifest.tables;
const PROJECT_GOAL = TABLES.ludy_projects.project_goal;

const goalTarget = (input: { goalId: string }) => ({ type: 'projects.project_goal', id: input.goalId });

const goalNotFound = () => new DomainError('PROJECT_GOAL_NOT_FOUND', 404, 'Không tìm thấy mục tiêu này');
const goalLinkNotFound = () => new DomainError('PROJECT_GOAL_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết mục tiêu này');

interface GoalRow {
  org_id: string;
  id: string;
  parent_goal_id: string | null;
  title: string;
  description: string | null;
  quarter: string | null;
  target_date: string | null;
  status: ProjectGoalStatus;
  health: ProjectGoalHealth;
  progress_mode: ProjectGoalProgressMode;
  metric_type: ProjectGoalMetricType;
  target_value: string | null;
  current_value: string | null;
  unit: string | null;
  manual_progress_pct: string;
  last_checkin_note: string | null;
  last_checkin_at: Date | null;
  last_checkin_by: string | null;
  owner_user_id: string | null;
  hr_okr_objective_id: string | null;
  hr_okr_key_result_id: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

interface JoinedGoalLinkRow {
  id: string;
  goal_id: string;
  project_id: string;
  project_name: string;
  project_status: string;
  project_owner_user_id: string | null;
  milestone_id: string | null;
  milestone_name: string | null;
  milestone_status: string | null;
  task_id: string | null;
  task_title: string | null;
  task_status: string | null;
  created_at: Date;
}

export function formatGoalPct(val: ReturnType<typeof money>): string {
  const fixed = val.toDecimalPlaces(2).toFixed();
  return fixed.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
}

function normalizeGoalDecimal(value: string | null): string | null {
  if (value === null) return null;
  const fixed = money(value).toDecimalPlaces(4).toFixed();
  if (!fixed.includes('.')) return fixed;
  return fixed.replace(/0+$/, '').replace(/\.$/, '');
}

function computeGoalAutoPct(done: number, total: number): string {
  if (total <= 0 || done <= 0) return '0';
  const pct = money(String(done)).div(String(total)).mul(100);
  if (pct.lte(0)) return '0';
  if (pct.gte(100)) return '100';
  return formatGoalPct(pct);
}

function computeGoalMetricPct(currentValue: string | null, targetValue: string | null): string {
  if (targetValue === null) return '0';
  const target = money(targetValue);
  if (target.lte(0)) return '0';
  const current = currentValue === null ? money('0') : money(currentValue);
  if (current.lte(0)) return '0';
  const pct = current.div(target).mul(100);
  if (pct.gte(100)) return '100';
  return formatGoalPct(pct);
}

const STALE_CHECKIN_MS = PROJECT_GOAL_STALE_DAYS * 24 * 60 * 60 * 1000;

function isGoalCheckinStale(
  row: Pick<GoalRow, 'status' | 'last_checkin_at' | 'created_at'>,
  nowMs: number,
): boolean {
  if (row.status !== 'active') return false;
  const refDate = row.last_checkin_at ?? row.created_at;
  return nowMs - new Date(refDate).getTime() > STALE_CHECKIN_MS;
}

function normalizeOptionalTrimmedText(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isProjectGoalHealth(value: unknown): value is ProjectGoalHealth {
  return typeof value === 'string' && (PROJECT_GOAL_HEALTHS as readonly string[]).includes(value);
}

async function emitGoalHealthChanged(
  ctx: { trx: Trx; orgId: string; emit: (type: string, payload: Record<string, unknown>) => Promise<unknown> },
  goalId: string,
  previousHealth: ProjectGoalHealth,
  nextHealth: ProjectGoalHealth,
): Promise<void> {
  if (previousHealth === nextHealth) return;
  const linkRows = await ctx.trx
    .selectFrom('ludy_projects.project_goal_link')
    .select('project_id')
    .distinct()
    .where('org_id', '=', ctx.orgId)
    .where('goal_id', '=', goalId)
    .orderBy('project_id', 'asc')
    .limit(PROJECT_AUTOMATION_GOAL_FANOUT_MAX)
    .execute();
  const projectIds = linkRows.map((row) => row.project_id);
  if (projectIds.length === 0) return;
  await ctx.emit('projects.goal.health_changed', {
    goalId,
    projectIds,
    previousHealth,
    health: nextHealth,
  });
}

function canEditGoalRow(ctx: QueryContext, row: Pick<GoalRow, 'owner_user_id' | 'created_by'>, userId: string): boolean {
  if (ctx.role === 'owner' || ctx.role === 'admin') return true;
  if (ctx.role !== 'member') return false;
  return row.owner_user_id === userId || row.created_by === userId;
}

function canReassignGoalOwner(ctx: QueryContext, row: Pick<GoalRow, 'created_by'>, userId: string): boolean {
  if (ctx.role === 'owner' || ctx.role === 'admin') return true;
  if (ctx.role !== 'member') return false;
  return row.created_by === userId;
}

export async function readProjectsGoalsEnabled(trx: Trx, orgId: string): Promise<boolean> {
  const row = await trx
    .selectFrom('ludy_kernel.tenant')
    .select(['projects_goals_enabled'])
    .where('org_id', '=', orgId)
    .executeTakeFirst();
  return row?.projects_goals_enabled === true;
}

async function assertProjectsGoalsEnabled(trx: Trx, orgId: string): Promise<void> {
  if (!(await readProjectsGoalsEnabled(trx, orgId))) {
    throw new DomainError('PROJECTS_GOALS_DISABLED', 409, 'Tính năng Mục tiêu dự án chưa được bật cho tổ chức này');
  }
}

async function hrModuleAvailable(ctx: QueryContext): Promise<boolean> {
  if (!ctx.installed('hr')) return false;
  if (ctx.appEnabled && !(await ctx.appEnabled('hr'))) return false;
  return true;
}

async function fetchHrOkrAlignment(
  ctx: QueryContext,
  ask: HrOkrAlignmentOptionsAsk,
): Promise<{ hrAvailable: boolean; objectives: HrOkrAlignmentObjective[] }> {
  if (!(await hrModuleAvailable(ctx))) {
    return { hrAvailable: false, objectives: [] };
  }
  try {
    const res = await ctx.query<HrOkrAlignmentOptionsResult>('hr.okr.alignment_options', ask);
    if (res.status !== 'ok') {
      return { hrAvailable: false, objectives: [] };
    }
    return { hrAvailable: true, objectives: res.value.objectives };
  } catch (error) {
    if (error instanceof DomainError && error.code === 'MODULE_OFF') {
      return { hrAvailable: false, objectives: [] };
    }
    if (error instanceof DomainError && error.code === 'FORBIDDEN') {
      return { hrAvailable: true, objectives: [] };
    }
    throw error;
  }
}

async function resolveHrOkrBridgeIds(
  ctx: QueryContext,
  objectiveId: string | null,
  keyResultId: string | null,
): Promise<{ objectiveId: string | null; keyResultId: string | null }> {
  if (objectiveId === null && keyResultId === null) {
    return { objectiveId: null, keyResultId: null };
  }
  const { hrAvailable, objectives } = await fetchHrOkrAlignment(ctx, {
    includeArchived: false,
    ...(objectiveId !== null ? { objectiveIds: [objectiveId] } : {}),
    ...(keyResultId !== null ? { keyResultIds: [keyResultId] } : {}),
  });
  if (!hrAvailable) {
    throw new DomainError('PROJECT_GOAL_HR_OFF', 409, 'Ứng dụng Nhân sự (OKR) đang tắt nên không thể liên kết OKR HR');
  }

  let matchedObjective: HrOkrAlignmentObjective | undefined;
  let matchedKeyResult: HrOkrAlignmentKeyResult | undefined;

  if (keyResultId !== null) {
    for (const obj of objectives) {
      const kr = obj.keyResults.find((item) => item.id === keyResultId);
      if (kr) {
        matchedObjective = obj;
        matchedKeyResult = kr;
        break;
      }
    }
    if (!matchedKeyResult || !matchedObjective) {
      throw new DomainError('PROJECT_GOAL_HR_OKR_NOT_FOUND', 404, 'Không tìm thấy kết quả then chốt HR hoặc bạn không có quyền truy cập');
    }
    if (objectiveId !== null && matchedKeyResult.objectiveId !== objectiveId) {
      throw new DomainError('PROJECT_GOAL_HR_OKR_MISMATCH', 422, 'Kết quả then chốt HR không thuộc mục tiêu OKR đã chọn');
    }
    return { objectiveId: matchedObjective.id, keyResultId: matchedKeyResult.id };
  }

  matchedObjective = objectives.find((obj) => obj.id === objectiveId);
  if (!matchedObjective) {
    throw new DomainError('PROJECT_GOAL_HR_OKR_NOT_FOUND', 404, 'Không tìm thấy mục tiêu OKR HR hoặc bạn không có quyền truy cập');
  }
  return { objectiveId: matchedObjective.id, keyResultId: null };
}

function buildHrAlignmentMaps(objectives: readonly HrOkrAlignmentObjective[]): {
  objectivesById: Map<string, HrOkrAlignmentObjective>;
  keyResultsById: Map<string, { objective: HrOkrAlignmentObjective; keyResult: HrOkrAlignmentKeyResult }>;
} {
  const objectivesById = new Map<string, HrOkrAlignmentObjective>();
  const keyResultsById = new Map<string, { objective: HrOkrAlignmentObjective; keyResult: HrOkrAlignmentKeyResult }>();
  for (const obj of objectives) {
    objectivesById.set(obj.id, obj);
    for (const kr of obj.keyResults) {
      keyResultsById.set(kr.id, { objective: obj, keyResult: kr });
    }
  }
  return { objectivesById, keyResultsById };
}

function resolveGoalHrAlignmentView(
  row: Pick<GoalRow, 'hr_okr_objective_id' | 'hr_okr_key_result_id'>,
  maps: ReturnType<typeof buildHrAlignmentMaps>,
): ProjectGoalHrAlignment | null {
  if (row.hr_okr_objective_id === null && row.hr_okr_key_result_id === null) {
    return null;
  }
  const krMatch = row.hr_okr_key_result_id !== null ? maps.keyResultsById.get(row.hr_okr_key_result_id) : undefined;
  const objMatch =
    krMatch?.objective ??
    (row.hr_okr_objective_id !== null ? maps.objectivesById.get(row.hr_okr_objective_id) : undefined);

  if (!objMatch) {
    return {
      objectiveId: row.hr_okr_objective_id,
      keyResultId: row.hr_okr_key_result_id,
      accessible: false,
      objectiveTitle: null,
      quarter: null,
      scope: null,
      keyResultTitle: null,
      keyResultProgressPct: null,
    };
  }
  return {
    objectiveId: objMatch.id,
    keyResultId: row.hr_okr_key_result_id,
    accessible: true,
    objectiveTitle: objMatch.title,
    quarter: objMatch.quarter,
    scope: objMatch.scope,
    keyResultTitle: krMatch?.keyResult.title ?? null,
    keyResultProgressPct: krMatch?.keyResult.progressPct ?? null,
  };
}

interface VisibleTaskProgressRow {
  project_id: string;
  milestone_id: string | null;
  task_id: string;
  status: string;
  is_overdue: boolean;
}

interface VisibleMilestoneProgressRow {
  id: string;
  project_id: string;
  status: string;
  is_overdue: boolean;
}

async function computeGoalRollupsAndViews(
  ctx: QueryContext,
  rows: readonly GoalRow[],
  options?: { preloadedHrObjectives?: readonly HrOkrAlignmentObjective[]; includeHrLookup?: boolean },
): Promise<ProjectGoalView[]> {
  if (rows.length === 0) return [];
  const userId = userOf(ctx.actor);
  const rowIdSet = new Set(rows.map((r) => r.id));
  const topLevelIds = rows.filter((r) => r.parent_goal_id === null).map((r) => r.id);

  // Load any non-archived child KRs of top-level objectives not already in `rows` so
  // `childGoalCount` and `auto_children` rollups stay accurate under single-goal loads or filters.
  const extraChildRows: GoalRow[] =
    topLevelIds.length > 0
      ? await ctx.trx
          .selectFrom('ludy_projects.project_goal')
          .selectAll()
          .where('org_id', '=', ctx.orgId)
          .where('parent_goal_id', 'in', topLevelIds)
          .where('status', '<>', 'archived')
          .execute()
      : [];

  const allRows: GoalRow[] = [...rows];
  for (const child of extraChildRows) {
    if (!rowIdSet.has(child.id)) {
      allRows.push(child);
      rowIdSet.add(child.id);
    }
  }
  const allGoalIds = allRows.map((r) => r.id);

  // Caller RLS (#2604 project_visibility) filters out links targeting hidden private projects automatically.
  const { rows: linkRows } = await sql<JoinedGoalLinkRow>`
    SELECT l.id,
           l.goal_id,
           l.project_id,
           p.name AS project_name,
           p.status AS project_status,
           p.owner_user_id AS project_owner_user_id,
           l.milestone_id,
           m.name AS milestone_name,
           m.status AS milestone_status,
           l.task_id,
           t.title AS task_title,
           t.status AS task_status,
           l.created_at
      FROM ludy_projects.project_goal_link l
      JOIN ludy_projects.project p
        ON p.org_id = l.org_id
       AND p.id = l.project_id
      LEFT JOIN ludy_projects.project_milestone m
        ON m.org_id = l.org_id
       AND m.id = l.milestone_id
      LEFT JOIN ludy_kernel.task t
        ON t.org_id = l.org_id
       AND t.id = l.task_id
     WHERE l.org_id = ${ctx.orgId}::uuid
       AND l.goal_id = ANY(${allGoalIds}::uuid[])
     ORDER BY l.created_at ASC, l.id ASC`.execute(ctx.trx);

  const linksByGoal = new Map<string, JoinedGoalLinkRow[]>();
  const autoTasksProjectIds = new Set<string>();
  const autoMilestonesProjectIds = new Set<string>();
  const modeByGoal = new Map<string, ProjectGoalProgressMode>();

  for (const g of allRows) {
    modeByGoal.set(g.id, g.progress_mode);
  }
  for (const l of linkRows) {
    const list = linksByGoal.get(l.goal_id) ?? [];
    list.push(l);
    linksByGoal.set(l.goal_id, list);
    const mode = modeByGoal.get(l.goal_id);
    if (mode === 'auto_milestones') {
      autoMilestonesProjectIds.add(l.project_id);
    } else {
      autoTasksProjectIds.add(l.project_id);
    }
  }

  const profileIds = Array.from(
    new Set(
      rows
        .flatMap((r) => [r.owner_user_id, r.last_checkin_by])
        .filter((id): id is string => id !== null),
    ),
  );
  const wantedHrObjIds = Array.from(
    new Set(rows.map((r) => r.hr_okr_objective_id).filter((id): id is string => id !== null)),
  );
  const wantedHrKrIds = Array.from(
    new Set(rows.map((r) => r.hr_okr_key_result_id).filter((id): id is string => id !== null)),
  );

  const shouldQueryHr =
    options?.includeHrLookup !== false &&
    options?.preloadedHrObjectives === undefined &&
    (wantedHrObjIds.length > 0 || wantedHrKrIds.length > 0);

  const [profiles, taskProgressResult, milestoneProgressResult, hrLookupResult] = await Promise.all([
    memberProfilesMap(ctx.trx, profileIds),
    autoTasksProjectIds.size > 0
      ? sql<VisibleTaskProgressRow>`
          SELECT pt.project_id,
                 pt.milestone_id,
                 pt.task_id,
                 t.status,
                 (t.status <> 'done' AND t.due IS NOT NULL AND t.due < pg_catalog.now()) AS is_overdue
            FROM ludy_projects.project_task pt
            JOIN ludy_kernel.task t
              ON t.org_id = pt.org_id
             AND t.id = pt.task_id
           WHERE pt.org_id = ${ctx.orgId}::uuid
             AND pt.project_id = ANY(${Array.from(autoTasksProjectIds)}::uuid[])
             AND t.status <> 'cancelled'`.execute(ctx.trx)
      : Promise.resolve({ rows: [] as VisibleTaskProgressRow[] }),
    autoMilestonesProjectIds.size > 0
      ? sql<VisibleMilestoneProgressRow>`
          SELECT pm.id,
                 pm.project_id,
                 pm.status,
                 (pm.status <> 'completed' AND pm.target_on IS NOT NULL AND pm.target_on < (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) AS is_overdue
            FROM ludy_projects.project_milestone pm
           WHERE pm.org_id = ${ctx.orgId}::uuid
             AND pm.project_id = ANY(${Array.from(autoMilestonesProjectIds)}::uuid[])
             AND pm.status <> 'archived'`.execute(ctx.trx)
      : Promise.resolve({ rows: [] as VisibleMilestoneProgressRow[] }),
    shouldQueryHr
      ? fetchHrOkrAlignment(ctx, {
          includeArchived: true,
          ...(wantedHrObjIds.length > 0 ? { objectiveIds: wantedHrObjIds } : {}),
          ...(wantedHrKrIds.length > 0 ? { keyResultIds: wantedHrKrIds } : {}),
        })
      : Promise.resolve({ hrAvailable: false, objectives: options?.preloadedHrObjectives ?? [] }),
  ]);

  const tasksByProject = new Map<string, VisibleTaskProgressRow[]>();
  for (const t of taskProgressResult.rows) {
    const list = tasksByProject.get(t.project_id) ?? [];
    list.push(t);
    tasksByProject.set(t.project_id, list);
  }

  const milestonesByProject = new Map<string, VisibleMilestoneProgressRow[]>();
  for (const m of milestoneProgressResult.rows) {
    const list = milestonesByProject.get(m.project_id) ?? [];
    list.push(m);
    milestonesByProject.set(m.project_id, list);
  }

  const computeBaseRollup = (row: GoalRow): {
    computedProgressPct: string;
    visibleDoneCount: number;
    visibleTotalCount: number;
  } => {
    const joinedLinks = linksByGoal.get(row.id) ?? [];
    const manualPct = formatGoalPct(money(row.manual_progress_pct));

    if (row.progress_mode === 'metric') {
      return {
        computedProgressPct: computeGoalMetricPct(row.current_value, row.target_value),
        visibleDoneCount: 0,
        visibleTotalCount: 0,
      };
    }

    if (row.progress_mode === 'auto_tasks') {
      const seenTasks = new Set<string>();
      const doneTasks = new Set<string>();
      for (const l of joinedLinks) {
        const projTasks = tasksByProject.get(l.project_id) ?? [];
        for (const t of projTasks) {
          if (l.task_id !== null && t.task_id !== l.task_id) continue;
          if (l.milestone_id !== null && t.milestone_id !== l.milestone_id) continue;
          seenTasks.add(t.task_id);
          if (t.status === 'done') doneTasks.add(t.task_id);
        }
      }
      const total = seenTasks.size;
      const done = doneTasks.size;
      return {
        computedProgressPct: computeGoalAutoPct(done, total),
        visibleDoneCount: done,
        visibleTotalCount: total,
      };
    }

    if (row.progress_mode === 'auto_milestones') {
      const seenMilestones = new Set<string>();
      const doneMilestones = new Set<string>();
      for (const l of joinedLinks) {
        if (l.task_id !== null) continue;
        const projMilestones = milestonesByProject.get(l.project_id) ?? [];
        for (const m of projMilestones) {
          if (l.milestone_id !== null && m.id !== l.milestone_id) continue;
          seenMilestones.add(m.id);
          if (m.status === 'completed') doneMilestones.add(m.id);
        }
      }
      const total = seenMilestones.size;
      const done = doneMilestones.size;
      return {
        computedProgressPct: computeGoalAutoPct(done, total),
        visibleDoneCount: done,
        visibleTotalCount: total,
      };
    }

    return {
      computedProgressPct: manualPct,
      visibleDoneCount: 0,
      visibleTotalCount: 0,
    };
  };

  // Precompute non-archived child KR progress for parent objectives (max depth 1, no recursion).
  const activeChildrenByParent = new Map<string, string[]>();
  for (const row of allRows) {
    if (row.parent_goal_id !== null && row.status !== 'archived') {
      const childRollup = computeBaseRollup(row);
      const list = activeChildrenByParent.get(row.parent_goal_id) ?? [];
      list.push(childRollup.computedProgressPct);
      activeChildrenByParent.set(row.parent_goal_id, list);
    }
  }

  const hrMaps = buildHrAlignmentMaps(hrLookupResult.objectives);
  const nowMs = Date.now();

  return rows.map((row) => {
    const joinedLinks = linksByGoal.get(row.id) ?? [];
    const links: ProjectGoalLinkView[] = joinedLinks.map((l) => {
      let doneCount = 0;
      let totalCount = 0;
      let overdueCount = 0;
      if (row.progress_mode === 'auto_milestones' && l.task_id === null) {
        const projMilestones = milestonesByProject.get(l.project_id) ?? [];
        for (const m of projMilestones) {
          if (l.milestone_id !== null && m.id !== l.milestone_id) continue;
          totalCount += 1;
          if (m.status === 'completed') doneCount += 1;
          else if (m.is_overdue) overdueCount += 1;
        }
      } else {
        const projTasks = tasksByProject.get(l.project_id) ?? [];
        for (const t of projTasks) {
          if (l.task_id !== null && t.task_id !== l.task_id) continue;
          if (l.milestone_id !== null && t.milestone_id !== l.milestone_id) continue;
          totalCount += 1;
          if (t.status === 'done') doneCount += 1;
          else if (t.is_overdue) overdueCount += 1;
        }
      }
      return {
        id: l.id,
        goalId: l.goal_id,
        projectId: l.project_id,
        projectName: l.project_name,
        projectStatus: l.project_status,
        milestoneId: l.milestone_id,
        milestoneName: l.milestone_name,
        milestoneStatus: l.milestone_status,
        taskId: l.task_id,
        taskTitle: l.task_title,
        taskStatus: l.task_status,
        doneCount,
        totalCount,
        overdueCount,
        progressPct: computeGoalAutoPct(doneCount, totalCount),
        canUnlink:
          row.status !== 'archived' &&
          l.project_status !== 'archived' &&
          canManageProject(ctx.role, userId, l.project_owner_user_id),
        createdAt: new Date(l.created_at).toISOString(),
      };
    });

    const manualPct = formatGoalPct(money(row.manual_progress_pct));
    const activeChildPcts = activeChildrenByParent.get(row.id) ?? [];
    let visibleDoneCount = 0;
    let visibleTotalCount = 0;
    let computedProgressPct = manualPct;

    if (row.progress_mode === 'auto_children') {
      visibleTotalCount = activeChildPcts.length;
      if (activeChildPcts.length === 0) {
        computedProgressPct = '0';
      } else {
        let sum = money('0');
        for (const childPctText of activeChildPcts) {
          const childPct = money(childPctText);
          sum = sum.plus(childPct);
          if (childPct.gte(100)) visibleDoneCount += 1;
        }
        const avg = sum.div(String(activeChildPcts.length));
        computedProgressPct = avg.lte(0) ? '0' : avg.gte(100) ? '100' : formatGoalPct(avg);
      }
    } else {
      const base = computeBaseRollup(row);
      computedProgressPct = base.computedProgressPct;
      visibleDoneCount = base.visibleDoneCount;
      visibleTotalCount = base.visibleTotalCount;
    }

    return {
      id: row.id,
      parentGoalId: row.parent_goal_id,
      title: row.title,
      description: row.description,
      quarter: row.quarter,
      targetDate: row.target_date,
      status: row.status,
      health: row.health,
      progressMode: row.progress_mode,
      metricType: row.metric_type,
      targetValue: normalizeGoalDecimal(row.target_value),
      currentValue: normalizeGoalDecimal(row.current_value),
      unit: row.unit,
      manualProgressPct: manualPct,
      computedProgressPct,
      visibleDoneCount,
      visibleTotalCount,
      childGoalCount: activeChildPcts.length,
      lastCheckinNote: row.last_checkin_note,
      lastCheckinAt: row.last_checkin_at ? new Date(row.last_checkin_at).toISOString() : null,
      lastCheckinBy: row.last_checkin_by,
      lastCheckinByName: ownerDisplayName(profiles, row.last_checkin_by),
      staleCheckin: isGoalCheckinStale(row, nowMs),
      ownerUserId: row.owner_user_id,
      ownerName: ownerDisplayName(profiles, row.owner_user_id),
      hrOkrObjectiveId: row.hr_okr_objective_id,
      hrOkrKeyResultId: row.hr_okr_key_result_id,
      hrAlignment: resolveGoalHrAlignmentView(row, hrMaps),
      canEdit: canEditGoalRow(ctx, row, userId),
      canReassignOwner: canReassignGoalOwner(ctx, row, userId),
      links,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  });
}

async function loadSingleGoalView(ctx: QueryContext, goalId: string): Promise<ProjectGoalView> {
  const row = await ctx.trx
    .selectFrom('ludy_projects.project_goal')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', goalId)
    .executeTakeFirst();
  if (!row) throw goalNotFound();
  const views = await computeGoalRollupsAndViews(ctx, [row]);
  const view = views[0];
  if (!view) throw goalNotFound();
  return view;
}

/**
 * Loads aligned Goal badges for one project and its milestones when `projects_goals_enabled` is ON.
 * Runs under caller RLS (`#2604 project_visibility`). Returns empty maps and `goalsEnabled: false` when OFF.
 */
export async function loadProjectAlignedGoalsSummary(
  ctx: QueryContext,
  projectId: string,
): Promise<{
  goalsEnabled: boolean;
  projectGoals: ProjectGoalAlignmentBadge[];
  milestoneGoals: Map<string, ProjectGoalAlignmentBadge[]>;
  taskGoals: Map<string, ProjectGoalAlignmentBadge[]>;
}> {
  const goalsEnabled = await readProjectsGoalsEnabled(ctx.trx, ctx.orgId);
  if (!goalsEnabled) {
    return { goalsEnabled: false, projectGoals: [], milestoneGoals: new Map(), taskGoals: new Map() };
  }

  const { rows: linkRows } = await sql<{
    link_id: string;
    goal_id: string;
    milestone_id: string | null;
    task_id: string | null;
  }>`
    SELECT l.id AS link_id,
           l.goal_id,
           l.milestone_id,
           l.task_id
      FROM ludy_projects.project_goal_link l
      JOIN ludy_projects.project_goal g
        ON g.org_id = l.org_id
       AND g.id = l.goal_id
     WHERE l.org_id = ${ctx.orgId}::uuid
       AND l.project_id = ${projectId}::uuid
       AND g.status <> 'archived'
     ORDER BY l.created_at ASC, l.id ASC`.execute(ctx.trx);

  if (linkRows.length === 0) {
    return { goalsEnabled: true, projectGoals: [], milestoneGoals: new Map(), taskGoals: new Map() };
  }

  const uniqueGoalIds = Array.from(new Set(linkRows.map((l) => l.goal_id)));
  const goalRows = await ctx.trx
    .selectFrom('ludy_projects.project_goal')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('id', 'in', uniqueGoalIds)
    .execute();

  const goalViews = await computeGoalRollupsAndViews(ctx, goalRows, { includeHrLookup: false });
  const goalsById = new Map(goalViews.map((g) => [g.id, g]));

  const projectGoals: ProjectGoalAlignmentBadge[] = [];
  const milestoneGoals = new Map<string, ProjectGoalAlignmentBadge[]>();
  const taskGoals = new Map<string, ProjectGoalAlignmentBadge[]>();

  for (const link of linkRows) {
    const goal = goalsById.get(link.goal_id);
    if (!goal) continue;
    const badge: ProjectGoalAlignmentBadge = {
      id: goal.id,
      linkId: link.link_id,
      title: goal.title,
      quarter: goal.quarter,
      status: goal.status,
      progressMode: goal.progressMode,
      computedProgressPct: goal.computedProgressPct,
    };
    if (link.milestone_id === null && link.task_id === null) {
      projectGoals.push(badge);
    } else if (link.milestone_id !== null) {
      const list = milestoneGoals.get(link.milestone_id) ?? [];
      list.push(badge);
      milestoneGoals.set(link.milestone_id, list);
    } else if (link.task_id !== null) {
      const list = taskGoals.get(link.task_id) ?? [];
      list.push(badge);
      taskGoals.set(link.task_id, list);
    }
  }

  return { goalsEnabled: true, projectGoals, milestoneGoals, taskGoals };
}

/**
 * Batch-loads aligned non-archived Goal badges for a list of projects in one link query + one rollup pass
 * under caller RLS (zero N+1). Deduplicates goals per project when a goal links both project and milestone(s).
 */
export async function loadProjectsAlignedGoalsMap(
  ctx: QueryContext,
  projectIds: readonly string[],
): Promise<Map<string, ProjectGoalAlignmentBadge[]>> {
  const result = new Map<string, ProjectGoalAlignmentBadge[]>();
  if (projectIds.length === 0) return result;

  const { rows: linkRows } = await sql<{
    link_id: string;
    goal_id: string;
    project_id: string;
  }>`
    SELECT l.id AS link_id,
           l.goal_id,
           l.project_id
      FROM ludy_projects.project_goal_link l
      JOIN ludy_projects.project_goal g
        ON g.org_id = l.org_id
       AND g.id = l.goal_id
     WHERE l.org_id = ${ctx.orgId}::uuid
       AND l.project_id = ANY(${Array.from(projectIds)}::uuid[])
       AND g.status <> 'archived'
     ORDER BY l.created_at ASC, l.id ASC`.execute(ctx.trx);

  if (linkRows.length === 0) return result;

  const uniqueGoalIds = Array.from(new Set(linkRows.map((l) => l.goal_id)));
  const goalRows = await ctx.trx
    .selectFrom('ludy_projects.project_goal')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('id', 'in', uniqueGoalIds)
    .execute();

  const goalViews = await computeGoalRollupsAndViews(ctx, goalRows, { includeHrLookup: false });
  const goalsById = new Map(goalViews.map((g) => [g.id, g]));
  const seenPerProject = new Map<string, Set<string>>();

  for (const link of linkRows) {
    const goal = goalsById.get(link.goal_id);
    if (!goal) continue;
    let seen = seenPerProject.get(link.project_id);
    if (!seen) {
      seen = new Set<string>();
      seenPerProject.set(link.project_id, seen);
    }
    if (seen.has(goal.id)) continue;
    seen.add(goal.id);

    const list = result.get(link.project_id) ?? [];
    list.push({
      id: goal.id,
      linkId: link.link_id,
      title: goal.title,
      quarter: goal.quarter,
      status: goal.status,
      progressMode: goal.progressMode,
      computedProgressPct: goal.computedProgressPct,
    });
    result.set(link.project_id, list);
  }

  return result;
}

export const projectsSettingsGet = defineQuery({
  name: 'projects.settings.get',
  input: zProjectSettingsGetInput,
  access: READERS,
  handler: async (ctx): Promise<ProjectSettingsResult> => {
    userOf(ctx.actor);
    const goalsEnabled = await readProjectsGoalsEnabled(ctx.trx, ctx.orgId);
    return {
      goalsEnabled,
      canToggle: ctx.role === 'owner' || ctx.role === 'admin',
    };
  },
});

export const projectsSettingsGoalsToggle = defineCommand({
  name: 'projects.settings.goals_toggle',
  input: zProjectGoalsToggleInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [tableWrite(kernelManifest.tables, 'ludy_kernel', 'tenant', ['projects_goals_enabled'])],
  handler: async (ctx, input): Promise<ProjectSettingsResult> => {
    userOf(ctx.actor);
    const previous = await readProjectsGoalsEnabled(ctx.trx, ctx.orgId);
    if (previous !== input.enabled) {
      await ctx.trx
        .updateTable('ludy_kernel.tenant')
        .set({ projects_goals_enabled: input.enabled })
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst();
    }
    ctx.audit({ goalsEnabled: input.enabled, previous });
    return {
      goalsEnabled: input.enabled,
      canToggle: true,
    };
  },
});

export const projectGoalList = defineQuery({
  name: 'projects.goal.list',
  input: zProjectGoalListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectGoalListResult> => {
    userOf(ctx.actor);
    const goalsEnabled = await readProjectsGoalsEnabled(ctx.trx, ctx.orgId);
    const canToggleGoals = ctx.role === 'owner' || ctx.role === 'admin';
    const canCreateGoals = ctx.role === 'owner' || ctx.role === 'admin' || ctx.role === 'member';

    if (!goalsEnabled) {
      return {
        goalsEnabled: false,
        canToggleGoals,
        canCreateGoals,
        hrAvailable: false,
        hrOkrOptions: [],
        goals: [],
      };
    }

    let q = ctx.trx
      .selectFrom('ludy_projects.project_goal')
      .selectAll()
      .where('org_id', '=', ctx.orgId);

    if (input.status) {
      q = q.where('status', '=', input.status);
    } else if (!input.includeArchived) {
      q = q.where('status', '<>', 'archived');
    }
    if (input.quarter) {
      q = q.where('quarter', '=', input.quarter);
    }
    const filterProjectId = input.projectId;
    if (filterProjectId) {
      q = q.where((eb) =>
        eb.exists(
          eb
            .selectFrom('ludy_projects.project_goal_link as l')
            .select('l.id')
            .whereRef('l.org_id', '=', 'ludy_projects.project_goal.org_id')
            .whereRef('l.goal_id', '=', 'ludy_projects.project_goal.id')
            .where('l.project_id', '=', filterProjectId),
        ),
      );
    }

    const goalRows = await q
      .orderBy(sql`CASE status WHEN 'at_risk' THEN 0 WHEN 'active' THEN 1 WHEN 'draft' THEN 2 WHEN 'achieved' THEN 3 ELSE 4 END`, 'asc')
      .orderBy('updated_at', 'desc')
      .orderBy('id', 'asc')
      .limit(200)
      .execute();

    const hrPickerPromise = input.includeHrOptions
      ? fetchHrOkrAlignment(ctx, {
          includeArchived: false,
          ...(input.quarter ? { quarter: input.quarter } : {}),
        })
      : undefined;

    const hrPickerResult = hrPickerPromise ? await hrPickerPromise : undefined;
    const hrLookupForGoals = await (async () => {
      const wantedObjIds = Array.from(
        new Set(goalRows.map((r) => r.hr_okr_objective_id).filter((id): id is string => id !== null)),
      );
      const wantedKrIds = Array.from(
        new Set(goalRows.map((r) => r.hr_okr_key_result_id).filter((id): id is string => id !== null)),
      );
      if (wantedObjIds.length === 0 && wantedKrIds.length === 0) {
        return hrPickerResult ?? { hrAvailable: await hrModuleAvailable(ctx), objectives: [] };
      }
      if (hrPickerResult) {
        // Check if any linked goal objective is archived or missing from active quarter filter.
        const activeObjSet = new Set(hrPickerResult.objectives.map((o) => o.id));
        const activeKrSet = new Set(hrPickerResult.objectives.flatMap((o) => o.keyResults.map((k) => k.id)));
        const missing =
          wantedObjIds.some((id) => !activeObjSet.has(id)) || wantedKrIds.some((id) => !activeKrSet.has(id));
        if (!missing) return hrPickerResult;
      }
      return fetchHrOkrAlignment(ctx, {
        includeArchived: true,
        ...(wantedObjIds.length > 0 ? { objectiveIds: wantedObjIds } : {}),
        ...(wantedKrIds.length > 0 ? { keyResultIds: wantedKrIds } : {}),
      });
    })();

    const goals = await computeGoalRollupsAndViews(ctx, goalRows, {
      preloadedHrObjectives: hrLookupForGoals.objectives,
    });

    return {
      goalsEnabled: true,
      canToggleGoals,
      canCreateGoals,
      hrAvailable: hrPickerResult?.hrAvailable ?? hrLookupForGoals.hrAvailable,
      hrOkrOptions: hrPickerResult?.objectives ?? [],
      goals,
    };
  },
});

async function assertValidParentGoal(
  trx: Trx,
  orgId: string,
  parentGoalId: string,
  options: { excludeGoalId?: string | undefined; checkActiveCap: boolean },
): Promise<void> {
  const parent = await trx
    .selectFrom('ludy_projects.project_goal')
    .select(['id', 'parent_goal_id', 'status'])
    .where('org_id', '=', orgId)
    .where('id', '=', parentGoalId)
    .executeTakeFirst();
  if (!parent) {
    throw new DomainError('PROJECT_GOAL_PARENT_NOT_FOUND', 404, 'Không tìm thấy mục tiêu cha');
  }
  if (parent.parent_goal_id !== null) {
    throw new DomainError(
      'PROJECT_GOAL_MAX_DEPTH_EXCEEDED',
      422,
      'Chỉ hỗ trợ tối đa 1 cấp (Mục tiêu -> Kết quả then chốt)',
    );
  }
  if (parent.status === 'archived') {
    throw new DomainError('PROJECT_GOAL_ARCHIVED', 409, 'Không thể gắn kết quả then chốt vào mục tiêu đã lưu trữ');
  }
  if (options.checkActiveCap) {
    let countQuery = trx
      .selectFrom('ludy_projects.project_goal')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('org_id', '=', orgId)
      .where('parent_goal_id', '=', parentGoalId)
      .where('status', '<>', 'archived');
    if (options.excludeGoalId) {
      countQuery = countQuery.where('id', '<>', options.excludeGoalId);
    }
    const countRow = await countQuery.executeTakeFirst();
    const activeChildren = Number(countRow?.n ?? '0');
    if (activeChildren >= PROJECT_GOAL_MAX_ACTIVE_CHILDREN) {
      throw new DomainError(
        'PROJECT_GOAL_MAX_CHILDREN',
        409,
        `Mỗi mục tiêu chỉ hỗ trợ tối đa ${PROJECT_GOAL_MAX_ACTIVE_CHILDREN} kết quả then chốt đang hoạt động`,
      );
    }
  }
}

export const projectGoalCreate = defineCommand({
  name: 'projects.goal.create',
  input: zProjectGoalCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_goal', [
      'parent_goal_id',
      'title',
      'description',
      'quarter',
      'target_date',
      'status',
      'health',
      'progress_mode',
      'metric_type',
      'target_value',
      'current_value',
      'unit',
      'manual_progress_pct',
      'owner_user_id',
      'hr_okr_objective_id',
      'hr_okr_key_result_id',
      'created_by',
    ]),
  ],
  handler: async (ctx, input): Promise<ProjectGoalMutateResult> => {
    const userId = userOf(ctx.actor);
    await assertProjectsGoalsEnabled(ctx.trx, ctx.orgId);

    const parentGoalId = input.parentGoalId ?? null;
    if (parentGoalId !== null) {
      await assertValidParentGoal(ctx.trx, ctx.orgId, parentGoalId, { checkActiveCap: true });
    }

    const ownerUserId = input.ownerUserId === undefined ? userId : input.ownerUserId;
    if (ownerUserId !== null) {
      await assertOrgMembers(ctx.trx, ctx.orgId, [ownerUserId]);
    }

    const manualPct = formatGoalPct(money(input.manualProgressPct ?? '0'));
    const bridge = await resolveHrOkrBridgeIds(
      ctx,
      input.hrOkrObjectiveId ?? null,
      input.hrOkrKeyResultId ?? null,
    );

    const targetValue = input.targetValue !== undefined && input.targetValue !== null
      ? normalizeGoalDecimal(input.targetValue)
      : null;
    const currentValue = input.currentValue !== undefined && input.currentValue !== null
      ? normalizeGoalDecimal(input.currentValue)
      : null;
    const unit = normalizeOptionalTrimmedText(input.unit);

    const created = await ctx.trx
      .insertInto('ludy_projects.project_goal')
      .values({
        org_id: ctx.orgId,
        parent_goal_id: parentGoalId,
        title: input.title,
        description: descriptionOf(input.description),
        quarter: input.quarter ?? null,
        target_date: input.targetDate ?? null,
        status: input.status ?? 'active',
        health: input.health ?? 'on_track',
        progress_mode: input.progressMode ?? 'auto_tasks',
        metric_type: input.metricType ?? 'percent',
        target_value: targetValue,
        current_value: currentValue,
        unit,
        manual_progress_pct: manualPct,
        owner_user_id: ownerUserId,
        hr_okr_objective_id: bridge.objectiveId,
        hr_okr_key_result_id: bridge.keyResultId,
        created_by: userId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    const auditedQuarter = input.quarter ?? null;
    const auditedStatus = input.status ?? 'active';
    const auditedProgressMode = input.progressMode ?? 'auto_tasks';
    ctx.audit({
      goalId: created.id,
      parentGoalId,
      title: auditValue(PROJECT_GOAL, 'title', input.title),
      quarter: auditedQuarter,
      status: auditedStatus,
      health: input.health ?? 'on_track',
      progressMode: auditedProgressMode,
      hrOkrObjectiveId: bridge.objectiveId,
      hrOkrKeyResultId: bridge.keyResultId,
    });

    const goal = await loadSingleGoalView(ctx, created.id);
    return { goalId: created.id, goal };
  },
});

export const projectGoalUpdate = defineCommand({
  name: 'projects.goal.update',
  input: zProjectGoalUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_goal', [
      'parent_goal_id',
      'title',
      'description',
      'quarter',
      'target_date',
      'status',
      'health',
      'progress_mode',
      'metric_type',
      'target_value',
      'current_value',
      'unit',
      'manual_progress_pct',
      'owner_user_id',
      'hr_okr_objective_id',
      'hr_okr_key_result_id',
      'updated_at',
    ]),
  ],
  target: goalTarget,
  handler: async (ctx, input): Promise<ProjectGoalMutateResult> => {
    const userId = userOf(ctx.actor);
    await assertProjectsGoalsEnabled(ctx.trx, ctx.orgId);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_goal')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.goalId)
      .executeTakeFirst();
    if (!existing) throw goalNotFound();

    if (!canEditGoalRow(ctx, existing, userId)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ quản trị viên hoặc chủ sở hữu mục tiêu mới sửa được mục tiêu này');
    }

    const nextStatus = input.status ?? existing.status;
    const nextParentGoalId = input.parentGoalId !== undefined ? input.parentGoalId : existing.parent_goal_id;
    const parentChanged = input.parentGoalId !== undefined && input.parentGoalId !== existing.parent_goal_id;

    if (parentChanged) {
      if (nextParentGoalId === existing.id) {
        throw new DomainError('PROJECT_GOAL_SELF_PARENT', 422, 'Mục tiêu không thể tự làm mục tiêu cha của chính nó');
      }
      if (nextParentGoalId !== null) {
        const hasChild = await ctx.trx
          .selectFrom('ludy_projects.project_goal')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('parent_goal_id', '=', existing.id)
          .limit(1)
          .executeTakeFirst();
        if (hasChild) {
          throw new DomainError(
            'PROJECT_GOAL_HAS_CHILDREN',
            422,
            'Mục tiêu đang có kết quả then chốt con nên không thể chuyển thành mục tiêu con',
          );
        }
        await assertValidParentGoal(ctx.trx, ctx.orgId, nextParentGoalId, {
          excludeGoalId: existing.id,
          checkActiveCap: nextStatus !== 'archived',
        });
      }
    } else if (
      nextParentGoalId !== null &&
      existing.status === 'archived' &&
      nextStatus !== 'archived'
    ) {
      await assertValidParentGoal(ctx.trx, ctx.orgId, nextParentGoalId, {
        excludeGoalId: existing.id,
        checkActiveCap: true,
      });
    }

    const nextOwnerUserId = input.ownerUserId;
    const ownerChanged = nextOwnerUserId !== undefined && nextOwnerUserId !== existing.owner_user_id;
    if (ownerChanged && !canReassignGoalOwner(ctx, existing, userId)) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ người tạo mục tiêu hoặc quản trị viên mới chuyển quyền phụ trách mục tiêu này',
      );
    }

    if (nextOwnerUserId !== undefined && nextOwnerUserId !== existing.owner_user_id && nextOwnerUserId !== null) {
      await assertOrgMembers(ctx.trx, ctx.orgId, [nextOwnerUserId]);
    }

    let nextHrObjectiveId = existing.hr_okr_objective_id;
    let nextHrKeyResultId = existing.hr_okr_key_result_id;
    const hrFieldsTouched = input.hrOkrObjectiveId !== undefined || input.hrOkrKeyResultId !== undefined;
    if (hrFieldsTouched) {
      if (input.hrOkrObjectiveId !== undefined) {
        nextHrObjectiveId = input.hrOkrObjectiveId;
        if (input.hrOkrObjectiveId === null && input.hrOkrKeyResultId === undefined) {
          nextHrKeyResultId = null;
        } else if (
          input.hrOkrObjectiveId !== existing.hr_okr_objective_id &&
          input.hrOkrKeyResultId === undefined
        ) {
          nextHrKeyResultId = null;
        }
      }
      if (input.hrOkrKeyResultId !== undefined) {
        nextHrKeyResultId = input.hrOkrKeyResultId;
        if (input.hrOkrKeyResultId === null && input.hrOkrObjectiveId === undefined) {
          // Keep existing objective when only detaching specific key result.
          nextHrObjectiveId = existing.hr_okr_objective_id;
        }
      }
      const objectiveChanged = nextHrObjectiveId !== existing.hr_okr_objective_id;
      const keyResultChanged = nextHrKeyResultId !== existing.hr_okr_key_result_id;
      const needsHrValidation =
        (objectiveChanged && nextHrObjectiveId !== null) ||
        (keyResultChanged && nextHrKeyResultId !== null) ||
        (objectiveChanged && nextHrKeyResultId !== null);
      if (needsHrValidation) {
        const bridge = await resolveHrOkrBridgeIds(ctx, nextHrObjectiveId, nextHrKeyResultId);
        nextHrObjectiveId = bridge.objectiveId;
        nextHrKeyResultId = bridge.keyResultId;
      }
    }

    await ctx.trx
      .updateTable('ludy_projects.project_goal')
      .set({
        ...(parentChanged ? { parent_goal_id: nextParentGoalId } : {}),
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.description !== undefined ? { description: descriptionOf(input.description) } : {}),
        ...(input.quarter !== undefined ? { quarter: input.quarter } : {}),
        ...(input.targetDate !== undefined ? { target_date: input.targetDate } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.health !== undefined ? { health: input.health } : {}),
        ...(input.progressMode !== undefined ? { progress_mode: input.progressMode } : {}),
        ...(input.metricType !== undefined ? { metric_type: input.metricType } : {}),
        ...(input.targetValue !== undefined
          ? { target_value: input.targetValue === null ? null : normalizeGoalDecimal(input.targetValue) }
          : {}),
        ...(input.currentValue !== undefined
          ? { current_value: input.currentValue === null ? null : normalizeGoalDecimal(input.currentValue) }
          : {}),
        ...(input.unit !== undefined ? { unit: normalizeOptionalTrimmedText(input.unit) } : {}),
        ...(input.manualProgressPct !== undefined
          ? { manual_progress_pct: formatGoalPct(money(input.manualProgressPct)) }
          : {}),
        ...(nextOwnerUserId !== undefined && nextOwnerUserId !== existing.owner_user_id
          ? { owner_user_id: nextOwnerUserId }
          : {}),
        ...(hrFieldsTouched
          ? {
              hr_okr_objective_id: nextHrObjectiveId,
              hr_okr_key_result_id: nextHrKeyResultId,
            }
          : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .executeTakeFirst();

    const auditedStatus = input.status ?? existing.status;
    const auditedProgressMode = input.progressMode ?? existing.progress_mode;
    ctx.audit({
      goalId: existing.id,
      parentGoalId: nextParentGoalId,
      ...(input.title !== undefined ? { title: auditValue(PROJECT_GOAL, 'title', input.title) } : {}),
      status: auditedStatus,
      health: input.health ?? existing.health,
      progressMode: auditedProgressMode,
      hrOkrObjectiveId: nextHrObjectiveId,
      hrOkrKeyResultId: nextHrKeyResultId,
    });

    if (input.health !== undefined && input.health !== existing.health) {
      await emitGoalHealthChanged(ctx, existing.id, existing.health, input.health);
    }

    const goal = await loadSingleGoalView(ctx, existing.id);
    return { goalId: existing.id, goal };
  },
});

export const projectGoalDelete = defineCommand({
  name: 'projects.goal.delete',
  input: zProjectGoalDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_goal', ['org_id', 'id']),
    tableWrite(TABLES, 'ludy_projects', 'project_goal_link', ['org_id', 'goal_id']),
  ],
  target: goalTarget,
  handler: async (ctx, input): Promise<ProjectGoalDeleteResult> => {
    const userId = userOf(ctx.actor);
    await assertProjectsGoalsEnabled(ctx.trx, ctx.orgId);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_goal')
      .select(['id', 'owner_user_id', 'created_by', 'title'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.goalId)
      .executeTakeFirst();
    if (!existing) throw goalNotFound();

    if (!canEditGoalRow(ctx, existing, userId)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ quản trị viên hoặc chủ sở hữu mục tiêu mới xóa được mục tiêu này');
    }

    await ctx.trx
      .deleteFrom('ludy_projects.project_goal')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({ goalId: existing.id, title: auditValue(PROJECT_GOAL, 'title', existing.title) });
    return { goalId: existing.id };
  },
});

export const projectGoalLink = defineCommand({
  name: 'projects.goal.link',
  input: zProjectGoalLinkInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [tableWrite(TABLES, 'ludy_projects', 'project_goal_link', ['goal_id', 'project_id', 'milestone_id', 'task_id', 'created_by'])],
  target: goalTarget,
  handler: async (ctx, input): Promise<ProjectGoalLinkResult> => {
    const userId = userOf(ctx.actor);
    await assertProjectsGoalsEnabled(ctx.trx, ctx.orgId);

    const goal = await ctx.trx
      .selectFrom('ludy_projects.project_goal')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.goalId)
      .executeTakeFirst();
    if (!goal) throw goalNotFound();
    if (goal.status === 'archived') {
      throw new DomainError('PROJECT_GOAL_ARCHIVED', 409, 'Không thể gắn dự án, cột mốc hoặc công việc vào mục tiêu đã lưu trữ');
    }

    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const milestoneId = input.milestoneId ?? null;
    const taskId = input.taskId ?? null;
    if (milestoneId !== null && taskId !== null) {
      throw new DomainError(
        'PROJECT_GOAL_LINK_INVALID_TARGET',
        422,
        'Chỉ chọn cột mốc hoặc công việc cho mỗi liên kết mục tiêu',
      );
    }

    if (milestoneId !== null) {
      const milestone = await ctx.trx
        .selectFrom('ludy_projects.project_milestone')
        .select(['id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', milestoneId)
        .executeTakeFirst();
      if (!milestone) {
        throw new DomainError('MILESTONE_NOT_FOUND', 404, 'Không tìm thấy cột mốc này trong dự án');
      }
      if (milestone.status === 'archived') {
        throw new DomainError('MILESTONE_ARCHIVED', 409, 'Không thể gắn mục tiêu vào cột mốc đã lưu trữ');
      }
    }

    if (taskId !== null) {
      const projectTask = await ctx.trx
        .selectFrom('ludy_projects.project_task')
        .select(['task_id'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('task_id', '=', taskId)
        .executeTakeFirst();
      if (!projectTask) {
        throw new DomainError('TASK_NOT_FOUND', 404, 'Không tìm thấy công việc này trong dự án');
      }
    }

    let dupQuery = ctx.trx
      .selectFrom('ludy_projects.project_goal_link')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('goal_id', '=', goal.id)
      .where('project_id', '=', project.id);
    dupQuery =
      milestoneId === null
        ? dupQuery.where('milestone_id', 'is', null)
        : dupQuery.where('milestone_id', '=', milestoneId);
    dupQuery =
      taskId === null
        ? dupQuery.where('task_id', 'is', null)
        : dupQuery.where('task_id', '=', taskId);
    const existingLink = await dupQuery.executeTakeFirst();

    if (existingLink) {
      return {
        linkId: existingLink.id,
        goalId: goal.id,
        projectId: project.id,
        milestoneId,
        taskId,
      };
    }

    const inserted = await ctx.trx
      .insertInto('ludy_projects.project_goal_link')
      .values({
        org_id: ctx.orgId,
        goal_id: goal.id,
        project_id: project.id,
        milestone_id: milestoneId,
        task_id: taskId,
        created_by: userId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    ctx.audit({
      goalId: goal.id,
      projectId: project.id,
      milestoneId,
      taskId,
      linkId: inserted.id,
    });

    return {
      linkId: inserted.id,
      goalId: goal.id,
      projectId: project.id,
      milestoneId,
      taskId,
    };
  },
});

export const projectGoalUnlink = defineCommand({
  name: 'projects.goal.unlink',
  input: zProjectGoalUnlinkInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [tableWrite(TABLES, 'ludy_projects', 'project_goal_link', ['org_id', 'id', 'project_id'])],
  target: (input) =>
    'linkId' in input
      ? { type: 'projects.project_goal_link', id: input.linkId }
      : { type: 'projects.project_goal', id: input.goalId },
  handler: async (ctx, input): Promise<ProjectGoalUnlinkResult> => {
    const userId = userOf(ctx.actor);
    await assertProjectsGoalsEnabled(ctx.trx, ctx.orgId);

    let linkRow:
      | { id: string; goal_id: string; project_id: string; milestone_id: string | null; task_id: string | null }
      | undefined;
    if ('linkId' in input) {
      linkRow = await ctx.trx
        .selectFrom('ludy_projects.project_goal_link')
        .select(['id', 'goal_id', 'project_id', 'milestone_id', 'task_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.linkId)
        .executeTakeFirst();
    } else {
      const milestoneId = input.milestoneId ?? null;
      const taskId = input.taskId ?? null;
      let q = ctx.trx
        .selectFrom('ludy_projects.project_goal_link')
        .select(['id', 'goal_id', 'project_id', 'milestone_id', 'task_id'])
        .where('org_id', '=', ctx.orgId)
        .where('goal_id', '=', input.goalId)
        .where('project_id', '=', input.projectId);
      q = milestoneId === null ? q.where('milestone_id', 'is', null) : q.where('milestone_id', '=', milestoneId);
      q = taskId === null ? q.where('task_id', 'is', null) : q.where('task_id', '=', taskId);
      linkRow = await q.executeTakeFirst();
    }

    if (!linkRow) throw goalLinkNotFound();

    const project = await loadProject(ctx.trx, ctx.orgId, linkRow.project_id, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const goal = await ctx.trx
      .selectFrom('ludy_projects.project_goal')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', linkRow.goal_id)
      .executeTakeFirst();
    if (!goal) throw goalNotFound();
    if (goal.status === 'archived') {
      throw new DomainError('PROJECT_GOAL_ARCHIVED', 409, 'Không thể gỡ liên kết của mục tiêu đã lưu trữ');
    }

    await ctx.trx
      .deleteFrom('ludy_projects.project_goal_link')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', linkRow.id)
      .execute();

    ctx.audit({
      linkId: linkRow.id,
      goalId: linkRow.goal_id,
      projectId: linkRow.project_id,
      milestoneId: linkRow.milestone_id,
      taskId: linkRow.task_id,
    });

    return {
      linkId: linkRow.id,
      goalId: linkRow.goal_id,
      projectId: linkRow.project_id,
      milestoneId: linkRow.milestone_id,
      taskId: linkRow.task_id,
    };
  },
});

export const projectGoalCheckin = defineCommand({
  name: 'projects.goal.checkin',
  input: zProjectGoalCheckinInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_goal', [
      'health',
      'current_value',
      'manual_progress_pct',
      'last_checkin_note',
      'last_checkin_at',
      'last_checkin_by',
      'updated_at',
    ]),
  ],
  target: goalTarget,
  handler: async (ctx, input): Promise<ProjectGoalMutateResult> => {
    const userId = userOf(ctx.actor);
    await assertProjectsGoalsEnabled(ctx.trx, ctx.orgId);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_goal')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.goalId)
      .executeTakeFirst();
    if (!existing) throw goalNotFound();

    if (!canEditGoalRow(ctx, existing, userId)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ quản trị viên hoặc chủ sở hữu mục tiêu mới cập nhật tiến độ mục tiêu này');
    }
    if (existing.status === 'archived') {
      throw new DomainError('PROJECT_GOAL_ARCHIVED', 409, 'Không thể cập nhật tiến độ cho mục tiêu đã lưu trữ');
    }

    const checkinSummary = normalizeOptionalTrimmedText(input.note);
    const notePresent = checkinSummary !== null;
    await ctx.trx
      .updateTable('ludy_projects.project_goal')
      .set({
        health: input.health,
        ...(input.currentValue !== undefined
          ? { current_value: input.currentValue === null ? null : normalizeGoalDecimal(input.currentValue) }
          : {}),
        ...(input.manualProgressPct !== undefined
          ? { manual_progress_pct: formatGoalPct(money(input.manualProgressPct)) }
          : {}),
        last_checkin_note: checkinSummary,
        last_checkin_at: ctx.now,
        last_checkin_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .executeTakeFirst();

    const goal = await loadSingleGoalView(ctx, existing.id);

    ctx.audit({
      goalId: existing.id,
      health: input.health,
      progressPct: goal.computedProgressPct,
      currentValue: goal.currentValue,
      hasNote: notePresent,
    });

    if (input.health !== existing.health) {
      await emitGoalHealthChanged(ctx, existing.id, existing.health, input.health);
    }

    return { goalId: existing.id, goal };
  },
});

export const projectGoalCheckins = defineQuery({
  name: 'projects.goal.checkins',
  input: zProjectGoalCheckinsInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectGoalCheckinsResult> => {
    userOf(ctx.actor);
    await assertProjectsGoalsEnabled(ctx.trx, ctx.orgId);

    const goal = await ctx.trx
      .selectFrom('ludy_projects.project_goal')
      .select(['id', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.goalId)
      .executeTakeFirst();
    if (!goal) throw goalNotFound();

    const { rows: events } = await sql<{
      id: string;
      occurred_at: Date;
      actor_id: string | null;
      detail: Record<string, unknown> | null;
    }>`
      SELECT e.id::text AS id,
             e.occurred_at,
             e.actor_id,
             e.detail
        FROM ludy_kernel.audit_event e
       WHERE e.org_id = ${ctx.orgId}::uuid
         AND e.occurred_at >= ${goal.created_at}
         AND e.command = 'projects.goal.checkin'
         AND e.target_type = 'projects.project_goal'
         AND e.target_id = ${goal.id}::uuid
         AND e.outcome = 'ok'
       ORDER BY e.occurred_at DESC, e.id DESC
       LIMIT ${PROJECT_GOAL_CHECKINS_LIMIT}`.execute(ctx.trx);

    const actorIds = Array.from(
      new Set(events.map((e) => e.actor_id).filter((id): id is string => id !== null)),
    );
    const profiles = await memberProfilesMap(ctx.trx, actorIds);

    const checkins: ProjectGoalCheckinItem[] = events.map((ev) => {
      const detail = ev.detail && typeof ev.detail === 'object' ? ev.detail : null;
      const health: ProjectGoalHealth = isProjectGoalHealth(detail?.health) ? detail.health : 'on_track';
      const progressPct = typeof detail?.progressPct === 'string' ? detail.progressPct : null;
      const currentValue = typeof detail?.currentValue === 'string' ? detail.currentValue : null;
      const hasNote = detail?.hasNote === true;
      return {
        id: ev.id,
        occurredAt: new Date(ev.occurred_at).toISOString(),
        actorId: ev.actor_id,
        actorName: ownerDisplayName(profiles, ev.actor_id),
        health,
        progressPct,
        currentValue,
        hasNote,
      };
    });

    return { goalId: goal.id, checkins };
  },
});

export const projectGoalCommands = [
  projectsSettingsGoalsToggle,
  projectGoalCreate,
  projectGoalUpdate,
  projectGoalDelete,
  projectGoalLink,
  projectGoalUnlink,
  projectGoalCheckin,
];

export interface ProjectGoalAiCheckinSource {
  goal: ProjectGoalView;
  childKrs: ProjectGoalView[];
  recentCheckins: Array<{
    occurredAt: string;
    health: ProjectGoalHealth;
    progressPct: string | null;
    currentValue: string | null;
    hasNote: boolean;
  }>;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

export const projectGoalAiCheckinSource = defineQuery({
  name: 'projects.goal.ai_checkin_source',
  input: zProjectGoalCheckinsInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectGoalAiCheckinSource> => {
    userOf(ctx.actor);
    await assertProjectsGoalsEnabled(ctx.trx, ctx.orgId);

    const goal = await loadSingleGoalView(ctx, input.goalId);

    let childKrs: ProjectGoalView[] = [];
    if (goal.parentGoalId === null) {
      const childRows = await ctx.trx
        .selectFrom('ludy_projects.project_goal')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('parent_goal_id', '=', goal.id)
        .where('status', '!=', 'archived')
        .orderBy('created_at', 'asc')
        .limit(PROJECT_GOAL_MAX_ACTIVE_CHILDREN)
        .execute();
      if (childRows.length > 0) {
        childKrs = await computeGoalRollupsAndViews(ctx, childRows as unknown as GoalRow[]);
      }
    }

    const { rows: events } = await sql<{
      occurred_at: Date;
      detail: Record<string, unknown> | null;
    }>`
      SELECT e.occurred_at,
             e.detail
        FROM ludy_kernel.audit_event e
       WHERE e.org_id = ${ctx.orgId}::uuid
         AND e.occurred_at >= ${new Date(goal.createdAt)}
         AND e.command = 'projects.goal.checkin'
         AND e.target_type = 'projects.project_goal'
         AND e.target_id = ${goal.id}::uuid
         AND e.outcome = 'ok'
       ORDER BY e.occurred_at DESC, e.id DESC
       LIMIT 5`.execute(ctx.trx);

    const recentCheckins = events.map((ev) => {
      const detail = ev.detail && typeof ev.detail === 'object' ? ev.detail : null;
      const health: ProjectGoalHealth = isProjectGoalHealth(detail?.health) ? detail.health : 'on_track';
      const progressPct = typeof detail?.progressPct === 'string' ? detail.progressPct : null;
      const currentValue = typeof detail?.currentValue === 'string' ? detail.currentValue : null;
      const hasNote = detail?.hasNote === true;
      return {
        occurredAt: new Date(ev.occurred_at).toISOString(),
        health,
        progressPct,
        currentValue,
        hasNote,
      };
    });

    const aiMeta = await loadProjectsAiMeta(ctx.trx, ctx.orgId);
    return {
      goal,
      childKrs,
      recentCheckins,
      aiStopped: aiMeta.aiStopped,
      aiBudgetSpent: aiMeta.aiBudgetSpent,
    };
  },
});

export const projectTaskGoalAlignment = defineQuery({
  name: 'projects.task.goal_alignment',
  input: zProjectTaskGoalAlignmentInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectTaskGoalAlignmentResult> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const { rows: taskRows } = await sql<{ milestone_id: string | null }>`
      SELECT pt.milestone_id
        FROM ludy_projects.project_task pt
        JOIN ludy_kernel.task t
          ON t.org_id = pt.org_id AND t.id = pt.task_id
       WHERE pt.org_id = ${ctx.orgId}::uuid
         AND pt.project_id = ${project.id}::uuid
         AND pt.task_id = ${input.taskId}::uuid`.execute(ctx.trx);
    const ptRow = taskRows[0];
    if (!ptRow) throw taskNotFound();

    const summary = await loadProjectAlignedGoalsSummary(ctx, project.id);
    if (!summary.goalsEnabled) {
      return {
        goalsEnabled: false,
        directGoals: [],
        milestoneGoals: [],
        projectGoals: [],
      };
    }

    return {
      goalsEnabled: true,
      directGoals: summary.taskGoals.get(input.taskId) ?? [],
      milestoneGoals: ptRow.milestone_id ? (summary.milestoneGoals.get(ptRow.milestone_id) ?? []) : [],
      projectGoals: summary.projectGoals,
    };
  },
});

export const projectGoalQueries = [
  projectsSettingsGet,
  projectGoalList,
  projectGoalCheckins,
  projectGoalAiCheckinSource,
  projectTaskGoalAlignment,
];
