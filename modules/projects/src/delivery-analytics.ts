// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic Sprint Delivery Analytics & Insights source (#6487, ADR-0065 section D2):
// zero new tables/migrations, zero cron jobs, zero SECURITY DEFINER, and zero ludy_notes reads.
// Every task, dependency, and GitHub link read joins ludy_kernel.task under caller ludy_tenant RLS.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  PROJECT_DELIVERY_ANALYTICS_WINDOW_DEFAULT,
  PROJECT_DELIVERY_ANALYTICS_WINDOW_MAX,
  PROJECT_DELIVERY_INSIGHTS_PR_SAMPLE_LIMIT,
  PROJECT_DELIVERY_INSIGHTS_TASK_SAMPLE_LIMIT,
  PROJECT_DELIVERY_STALLED_PR_DAYS,
  PROJECT_TASK_ISSUE_TYPES,
  PROJECT_TASK_PRIORITIES,
  zId,
  zProjectDeliveryAnalyticsInput,
  type ProjectDeliveryAnalytics,
  type ProjectDeliveryAnalyticsInput,
  type ProjectDeliveryDistribution,
  type ProjectDeliveryIssueTypeBucket,
  type ProjectDeliveryLeadTime,
  type ProjectDeliveryMilestoneBucket,
  type ProjectDeliveryPredictability,
  type ProjectDeliveryPredictabilityPoint,
  type ProjectDeliveryPriorityBucket,
  type ProjectDeliveryScopeCreep,
  type ProjectMilestoneStatus,
  type ProjectStatus,
  type ProjectTaskCard,
  type ProjectTaskIssueType,
  type ProjectTaskPriority,
} from '@ludy/kernel-contract';
import { defineQuery } from '@ludy/kernel-runtime';
import { computeMetricsForProject } from './cycles.ts';
import { READERS, loadProject, userOf, type Trx } from './shared.ts';

type TaskStatus = ProjectTaskCard['status'];

export interface ProjectDeliveryInsightsSourceTaskSample {
  id: string;
  title: string;
  tainted: boolean;
  status: TaskStatus;
  priority: ProjectTaskPriority;
  issueType: ProjectTaskIssueType;
  due: string | null;
  blockedCount: number;
}

export interface ProjectDeliveryInsightsSourceStalledPr {
  id: string;
  repoFullName: string;
  externalNumber: number;
  externalTitle: string;
  externalState: string;
  tainted: boolean;
  ageDays: number;
}

export interface ProjectDeliveryInsightsSource {
  project: {
    id: string;
    name: string;
    status: ProjectStatus;
  };
  analytics: ProjectDeliveryAnalytics;
  riskTasks: ProjectDeliveryInsightsSourceTaskSample[];
  stalledPrs: ProjectDeliveryInsightsSourceStalledPr[];
  truncated: boolean;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

const ZERO_SCOPE_CREEP: ProjectDeliveryScopeCreep = {
  committedTasks: 0,
  committedPoints: 0,
  addedMidSprintTasks: 0,
  addedMidSprintPoints: 0,
  removedTasks: 0,
  removedPoints: 0,
  carriedOverTasks: 0,
  carriedOverPoints: 0,
};

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

function toEpochMs(value: Date | string): number {
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

export function percentileHours(sortedAsc: readonly number[], quantile: number): number | null {
  if (sortedAsc.length === 0) return null;
  if (sortedAsc.length === 1) return roundOneDecimal(sortedAsc[0]!);
  const idx = quantile * (sortedAsc.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const loVal = sortedAsc[lo]!;
  const hiVal = sortedAsc[hi]!;
  return roundOneDecimal(loVal + (idx - lo) * (hiVal - loVal));
}

async function computeScopeCreep(
  trx: Trx,
  orgId: string,
  projectId: string,
  selectedCycle: ProjectDeliveryAnalytics['selectedCycle'],
): Promise<ProjectDeliveryScopeCreep> {
  if (!selectedCycle) return { ...ZERO_SCOPE_CREEP };

  const historyRows = await trx
    .selectFrom('ludy_projects.project_cycle_task_history as h')
    .innerJoin('ludy_kernel.task as t', (join) => join.onRef('t.org_id', '=', 'h.org_id').onRef('t.id', '=', 'h.task_id'))
    .select([
      'h.task_id',
      'h.story_points',
      'h.joined_at',
      'h.left_at',
      'h.left_reason',
      't.status as live_status',
    ])
    .where('h.org_id', '=', orgId)
    .where('h.project_id', '=', projectId)
    .where('h.cycle_id', '=', selectedCycle.id)
    .orderBy('h.joined_at', 'asc')
    .orderBy('h.id', 'asc')
    .execute();

  const historyByTask = new Map<string, typeof historyRows>();
  for (const row of historyRows) {
    const existing = historyByTask.get(row.task_id);
    if (existing) existing.push(row);
    else historyByTask.set(row.task_id, [row]);
  }

  interface CurrentMemberInfo {
    taskStatus: string;
    storyPoints: number | null;
    carriedOver: boolean;
  }

  const currentMembers = new Map<string, CurrentMemberInfo>();
  if (selectedCycle.status === 'completed') {
    const snapshotRows = await trx
      .selectFrom('ludy_projects.project_cycle_snapshot as s')
      .innerJoin('ludy_kernel.task as t', (join) => join.onRef('t.org_id', '=', 's.org_id').onRef('t.id', '=', 's.task_id'))
      .select(['s.task_id', 's.task_status', 's.story_points', 's.carried_over'])
      .where('s.org_id', '=', orgId)
      .where('s.project_id', '=', projectId)
      .where('s.cycle_id', '=', selectedCycle.id)
      .execute();
    for (const s of snapshotRows) {
      currentMembers.set(s.task_id, {
        taskStatus: s.task_status,
        storyPoints: s.story_points,
        carriedOver: s.carried_over,
      });
    }
  } else {
    const liveRows = await trx
      .selectFrom('ludy_projects.project_task as pt')
      .innerJoin('ludy_kernel.task as t', (join) => join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'))
      .select(['pt.task_id', 't.status', 'pt.story_points'])
      .where('pt.org_id', '=', orgId)
      .where('pt.project_id', '=', projectId)
      .where('pt.cycle_id', '=', selectedCycle.id)
      .execute();
    for (const row of liveRows) {
      currentMembers.set(row.task_id, {
        taskStatus: row.status,
        storyPoints: row.story_points,
        carriedOver: false,
      });
    }
  }

  const allTaskIds = new Set<string>([...historyByTask.keys(), ...currentMembers.keys()]);
  const commitCutoffMs =
    selectedCycle.startedAt !== null
      ? toEpochMs(selectedCycle.startedAt)
      : toEpochMs(`${selectedCycle.startsOn}T00:00:00+07:00`);

  let committedTasks = 0;
  let committedPoints = 0;
  let addedMidSprintTasks = 0;
  let addedMidSprintPoints = 0;
  let removedTasks = 0;
  let removedPoints = 0;
  let carriedOverTasks = 0;
  let carriedOverPoints = 0;

  for (const taskId of allTaskIds) {
    const intervals = historyByTask.get(taskId) ?? [];
    const firstInterval = intervals[0];
    const lastInterval = intervals[intervals.length - 1];
    const member = currentMembers.get(taskId);
    const effectiveStatus = member?.taskStatus ?? firstInterval?.live_status ?? null;
    if (effectiveStatus === 'cancelled') continue;

    const currentPoints = Math.max(
      0,
      member ? (member.storyPoints ?? 0) : (lastInterval?.story_points ?? firstInterval?.story_points ?? 0),
    );

    if (selectedCycle.status === 'upcoming') {
      if (member) {
        committedTasks += 1;
        committedPoints += currentPoints;
      }
      continue;
    }

    const commitInterval = intervals.find((iv) => {
      const joinedMs = toEpochMs(iv.joined_at);
      if (Number.isNaN(joinedMs) || joinedMs > commitCutoffMs) return false;
      if (iv.left_at === null) return true;
      const leftMs = toEpochMs(iv.left_at);
      return !Number.isNaN(leftMs) && leftMs > commitCutoffMs;
    });

    if (!member) {
      const leftMs = lastInterval?.left_at ? toEpochMs(lastInterval.left_at) : Number.NaN;
      if (!lastInterval || lastInterval.left_at === null || Number.isNaN(leftMs) || leftMs <= commitCutoffMs) {
        continue;
      }

      if (commitInterval) {
        committedTasks += 1;
        committedPoints += Math.max(0, commitInterval.story_points ?? 0);
      } else {
        addedMidSprintTasks += 1;
        addedMidSprintPoints += Math.max(0, lastInterval.story_points ?? 0);
      }

      if (lastInterval.left_reason === 'reassigned' || lastInterval.left_reason === 'removed_from_project') {
        removedTasks += 1;
        removedPoints += Math.max(0, lastInterval.story_points ?? 0);
      }
      if (selectedCycle.status === 'completed' && lastInterval.left_reason === 'carryover') {
        carriedOverTasks += 1;
        carriedOverPoints += Math.max(0, lastInterval.story_points ?? 0);
      }
      continue;
    }

    if (commitInterval || intervals.length === 0) {
      committedTasks += 1;
      committedPoints += Math.max(0, commitInterval ? (commitInterval.story_points ?? 0) : (member.storyPoints ?? 0));
    } else {
      addedMidSprintTasks += 1;
      addedMidSprintPoints += Math.max(0, member.storyPoints ?? 0);
    }

    if (selectedCycle.status === 'completed' && (member.carriedOver === true || lastInterval?.left_reason === 'carryover')) {
      carriedOverTasks += 1;
      carriedOverPoints += currentPoints;
    }
  }

  return {
    committedTasks,
    committedPoints,
    addedMidSprintTasks,
    addedMidSprintPoints,
    removedTasks,
    removedPoints,
    carriedOverTasks,
    carriedOverPoints,
  };
}

function buildPredictability(
  velocity: ProjectDeliveryAnalytics['velocity'],
  pointsEnabled: boolean,
): ProjectDeliveryPredictability {
  const cycles: ProjectDeliveryPredictabilityPoint[] = velocity.map((v) => {
    let ratioPct = 0;
    if (v.committedPoints > 0) {
      ratioPct = roundOneDecimal((v.completedPoints / v.committedPoints) * 100);
    } else if (!pointsEnabled && v.totalTasks > 0) {
      ratioPct = roundOneDecimal((v.completedTasks / v.totalTasks) * 100);
    }
    return {
      cycleId: v.cycleId,
      number: v.number,
      name: v.name,
      committedPoints: v.committedPoints,
      completedPoints: v.completedPoints,
      committedTasks: v.totalTasks,
      completedTasks: v.completedTasks,
      ratioPct,
    };
  });

  const qualifying = cycles.filter((c) => (pointsEnabled ? c.committedPoints > 0 : c.committedPoints > 0 || c.committedTasks > 0));
  const averagePredictabilityPct =
    qualifying.length > 0 ? roundOneDecimal(qualifying.reduce((sum, c) => sum + c.ratioPct, 0) / qualifying.length) : 0;

  return {
    cycles,
    averagePredictabilityPct,
  };
}

async function computeLeadTime(trx: Trx, orgId: string, projectId: string): Promise<ProjectDeliveryLeadTime> {
  const rows = await trx
    .selectFrom('ludy_projects.project_task as pt')
    .innerJoin('ludy_kernel.task as t', (join) => join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'))
    .select(['t.created_at', 't.done_at', 't.updated_at'])
    .where('pt.org_id', '=', orgId)
    .where('pt.project_id', '=', projectId)
    .where('t.status', '=', 'done')
    // Exclude historical tasks imported already-done (whose done_at === created_at) so 0h import timestamps do not skew lead time.
    .where(
      sql<boolean>`NOT (COALESCE(t.source_ref ->> 'type', '') = 'projects.import' AND COALESCE(t.source_ref ->> 'importedDone', '') = 'true' AND t.done_at = t.created_at)`,
    )
    .execute();

  const durationsHours: number[] = [];
  for (const row of rows) {
    const startMs = toEpochMs(row.created_at);
    const endMs = toEpochMs(row.done_at ?? row.updated_at);
    if (Number.isNaN(startMs) || Number.isNaN(endMs)) continue;
    durationsHours.push(Math.max(0, (endMs - startMs) / 3_600_000));
  }
  durationsHours.sort((a, b) => a - b);

  return {
    completedCount: durationsHours.length,
    medianHours: percentileHours(durationsHours, 0.5),
    p75Hours: percentileHours(durationsHours, 0.75),
  };
}

async function computeDistribution(
  trx: Trx,
  orgId: string,
  projectId: string,
  nowMs: number,
): Promise<ProjectDeliveryDistribution> {
  const [taskRows, milestoneRows, blockedRows, stalledPrRows] = await Promise.all([
    trx
      .selectFrom('ludy_projects.project_task as pt')
      .innerJoin('ludy_kernel.task as t', (join) => join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'))
      .select(['pt.task_id', 'pt.priority', 'pt.issue_type', 'pt.milestone_id', 'pt.story_points', 't.status', 't.due'])
      .where('pt.org_id', '=', orgId)
      .where('pt.project_id', '=', projectId)
      .where('t.status', '<>', 'cancelled')
      .execute(),
    trx
      .selectFrom('ludy_projects.project_milestone')
      .select(['id', 'name', 'status', 'target_on'])
      .where('org_id', '=', orgId)
      .where('project_id', '=', projectId)
      .orderBy('sort_key', 'asc')
      .orderBy('name', 'asc')
      .execute(),
    sql<{ count: string }>`
      SELECT pg_catalog.count(DISTINCT td.blocked_task_id)::text AS count
        FROM ludy_projects.task_dependency td
        JOIN ludy_kernel.task t_blocked
          ON t_blocked.org_id = td.org_id AND t_blocked.id = td.blocked_task_id
        JOIN ludy_kernel.task t_blocker
          ON t_blocker.org_id = td.org_id AND t_blocker.id = td.blocker_task_id
       WHERE td.org_id = ${orgId}::uuid
         AND td.project_id = ${projectId}::uuid
         AND t_blocked.status NOT IN ('done', 'cancelled')
         AND t_blocker.status NOT IN ('done', 'cancelled')`.execute(trx),
    sql<{ count: string }>`
      SELECT pg_catalog.count(DISTINCT g.id)::text AS count
        FROM ludy_projects.github_task_link g
        JOIN ludy_kernel.task t
          ON t.org_id = g.org_id AND t.id = g.task_id
       WHERE g.org_id = ${orgId}::uuid
         AND g.project_id = ${projectId}::uuid
         AND g.kind = 'pull_request'
         AND g.external_state IN ('open', 'draft')
         AND t.status NOT IN ('done', 'cancelled')
         AND COALESCE(g.last_remote_event_at, g.updated_at, g.created_at)
             < (pg_catalog.now() - (${String(PROJECT_DELIVERY_STALLED_PR_DAYS)} || ' days')::interval)`.execute(trx),
  ]);

  const priorityMap = new Map<ProjectTaskPriority, ProjectDeliveryPriorityBucket>();
  for (const priority of PROJECT_TASK_PRIORITIES) {
    priorityMap.set(priority, { priority, totalCount: 0, openCount: 0, doneCount: 0, totalPoints: 0 });
  }

  const issueTypeMap = new Map<ProjectTaskIssueType, ProjectDeliveryIssueTypeBucket>();
  for (const issueType of PROJECT_TASK_ISSUE_TYPES) {
    issueTypeMap.set(issueType, { issueType, totalCount: 0, openCount: 0, doneCount: 0, totalPoints: 0 });
  }

  const milestoneMap = new Map<string, ProjectDeliveryMilestoneBucket>();
  for (const ms of milestoneRows) {
    milestoneMap.set(ms.id, {
      milestoneId: ms.id,
      name: ms.name,
      status: ms.status as ProjectMilestoneStatus,
      targetOn: ms.target_on ? String(ms.target_on).slice(0, 10) : null,
      totalCount: 0,
      openCount: 0,
      doneCount: 0,
      totalPoints: 0,
    });
  }
  const unassignedMilestone: ProjectDeliveryMilestoneBucket = {
    milestoneId: null,
    name: '',
    status: null,
    targetOn: null,
    totalCount: 0,
    openCount: 0,
    doneCount: 0,
    totalPoints: 0,
  };

  let overdueCount = 0;

  for (const row of taskRows) {
    const isDone = row.status === 'done';
    const points = Math.max(0, row.story_points ?? 0);

    if (!isDone && row.due !== null) {
      const dueMs = toEpochMs(row.due);
      if (!Number.isNaN(dueMs) && dueMs < nowMs) overdueCount += 1;
    }

    const pKey = PROJECT_TASK_PRIORITIES.includes(row.priority as ProjectTaskPriority)
      ? (row.priority as ProjectTaskPriority)
      : 'none';
    const pBucket = priorityMap.get(pKey)!;
    pBucket.totalCount += 1;
    if (isDone) pBucket.doneCount += 1;
    else pBucket.openCount += 1;
    pBucket.totalPoints += points;

    const typeKey = PROJECT_TASK_ISSUE_TYPES.includes(row.issue_type as ProjectTaskIssueType)
      ? (row.issue_type as ProjectTaskIssueType)
      : 'task';
    const typeBucket = issueTypeMap.get(typeKey)!;
    typeBucket.totalCount += 1;
    if (isDone) typeBucket.doneCount += 1;
    else typeBucket.openCount += 1;
    typeBucket.totalPoints += points;

    const msBucket = row.milestone_id ? milestoneMap.get(row.milestone_id) ?? unassignedMilestone : unassignedMilestone;
    msBucket.totalCount += 1;
    if (isDone) msBucket.doneCount += 1;
    else msBucket.openCount += 1;
    msBucket.totalPoints += points;
  }

  const byMilestone = [...milestoneMap.values()];
  if (unassignedMilestone.totalCount > 0) byMilestone.push(unassignedMilestone);

  return {
    byPriority: [...priorityMap.values()],
    byIssueType: [...issueTypeMap.values()],
    byMilestone,
    overdueCount,
    blockedCount: Number(blockedRows.rows[0]?.count ?? 0),
    stalledPrCount: Number(stalledPrRows.rows[0]?.count ?? 0),
  };
}

async function countHiddenProjectScopeTasks(
  trx: Trx,
  orgId: string,
  projectId: string,
  selectedCycle: ProjectDeliveryAnalytics['selectedCycle'],
): Promise<number> {
  if (selectedCycle && selectedCycle.status === 'completed') {
    const { rows } = await sql<{ count: string }>`
      SELECT pg_catalog.count(DISTINCT task_id)::text AS count
        FROM (
          SELECT pt.task_id
            FROM ludy_projects.project_task pt
           WHERE pt.org_id = ${orgId}::uuid
             AND pt.project_id = ${projectId}::uuid
             AND NOT EXISTS (
               SELECT 1 FROM ludy_kernel.task t
                WHERE t.org_id = pt.org_id AND t.id = pt.task_id
             )
          UNION ALL
          SELECT s.task_id
            FROM ludy_projects.project_cycle_snapshot s
           WHERE s.org_id = ${orgId}::uuid
             AND s.project_id = ${projectId}::uuid
             AND s.cycle_id = ${selectedCycle.id}::uuid
             AND NOT EXISTS (
               SELECT 1 FROM ludy_kernel.task t
                WHERE t.org_id = s.org_id AND t.id = s.task_id
             )
        ) hidden_tasks`.execute(trx);
    return Number(rows[0]?.count ?? 0);
  }

  const { rows } = await sql<{ count: string }>`
    SELECT pg_catalog.count(*)::text AS count
      FROM ludy_projects.project_task pt
     WHERE pt.org_id = ${orgId}::uuid
       AND pt.project_id = ${projectId}::uuid
       AND NOT EXISTS (
         SELECT 1 FROM ludy_kernel.task t
          WHERE t.org_id = pt.org_id AND t.id = pt.task_id
       )`.execute(trx);
  return Number(rows[0]?.count ?? 0);
}

async function buildDeliveryAnalytics(
  trx: Trx,
  orgId: string,
  input: ProjectDeliveryAnalyticsInput,
  nowTs: Date | string,
): Promise<{
  project: { id: string; name: string; status: ProjectStatus };
  analytics: ProjectDeliveryAnalytics;
}> {
  const project = await loadProject(trx, orgId, input.projectId, false);
  const windowCycles = Math.min(
    PROJECT_DELIVERY_ANALYTICS_WINDOW_MAX,
    Math.max(1, input.windowCycles ?? PROJECT_DELIVERY_ANALYTICS_WINDOW_DEFAULT),
  );
  const nowMs = toEpochMs(nowTs);

  const cycleMetrics = await computeMetricsForProject(trx, orgId, project.id, input.cycleId, nowTs, windowCycles);

  const [scopeCreep, leadTime, distribution, hiddenByEntityCount] = await Promise.all([
    computeScopeCreep(trx, orgId, project.id, cycleMetrics.selectedCycle),
    computeLeadTime(trx, orgId, project.id),
    computeDistribution(trx, orgId, project.id, Number.isNaN(nowMs) ? Date.now() : nowMs),
    countHiddenProjectScopeTasks(trx, orgId, project.id, cycleMetrics.selectedCycle),
  ]);

  const predictability = buildPredictability(cycleMetrics.velocity, project.points_enabled);

  return {
    project: {
      id: project.id,
      name: project.name,
      status: project.status as ProjectStatus,
    },
    analytics: {
      projectId: project.id,
      projectName: project.name,
      projectStatus: project.status as ProjectStatus,
      cyclesEnabled: project.cycles_enabled,
      pointsEnabled: project.points_enabled,
      windowCycles,
      selectedCycle: cycleMetrics.selectedCycle,
      burndown: cycleMetrics.burndown,
      velocity: cycleMetrics.velocity,
      averageVelocityTasks: cycleMetrics.averageVelocityTasks,
      averageVelocityPoints: cycleMetrics.averageVelocityPoints,
      scopeCreep,
      predictability,
      leadTime,
      distribution,
      hiddenByEntityCount,
    },
  };
}

export const projectDeliveryAnalytics = defineQuery({
  name: 'projects.project.delivery_analytics',
  input: zProjectDeliveryAnalyticsInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectDeliveryAnalytics> => {
    userOf(ctx.actor);
    const { rows: clockRows } = await sql<{ now_ts: Date | string }>`SELECT pg_catalog.now() AS now_ts`.execute(ctx.trx);
    const nowTs = clockRows[0]?.now_ts ?? new Date();
    const { analytics } = await buildDeliveryAnalytics(ctx.trx, ctx.orgId, input, nowTs);
    return analytics;
  },
});

export const projectDeliveryInsightsSource = defineQuery({
  name: 'projects.project.delivery_insights_source',
  input: z.strictObject({
    projectId: zId,
    cycleId: zId.optional(),
    windowCycles: z.number().int().min(1).max(PROJECT_DELIVERY_ANALYTICS_WINDOW_MAX).optional(),
  }),
  access: READERS,
  handler: async (ctx, input): Promise<ProjectDeliveryInsightsSource> => {
    userOf(ctx.actor);
    const { rows: metaRows } = await sql<{
      now_ts: Date | string;
      ai_stopped: boolean;
      budget_spent: boolean;
    }>`
      SELECT
        pg_catalog.now() AS now_ts,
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
    const nowTs = meta?.now_ts ?? new Date();
    const { project, analytics } = await buildDeliveryAnalytics(ctx.trx, ctx.orgId, input, nowTs);

    // Bounded sample of visible at-risk / blocked / overdue tasks (zero ludy_notes reads).
    const [{ rows: taskRows }, { rows: prRows }] = await Promise.all([
      sql<{
        id: string;
        title: string;
        tainted: boolean;
        status: string;
        priority: string;
        issue_type: string;
        due: Date | string | null;
        blocked_count: string;
      }>`
        SELECT
          t.id,
          t.title,
          t.tainted,
          t.status,
          pt.priority,
          pt.issue_type,
          t.due,
          (
            SELECT pg_catalog.count(*)::text
              FROM ludy_projects.task_dependency td
              JOIN ludy_kernel.task t2
                ON t2.org_id = td.org_id AND t2.id = td.blocked_task_id
             WHERE td.org_id = pt.org_id
               AND td.project_id = pt.project_id
               AND td.blocker_task_id = t.id
               AND t2.status NOT IN ('done', 'cancelled')
          ) AS blocked_count
        FROM ludy_projects.project_task pt
        JOIN ludy_kernel.task t
          ON t.org_id = pt.org_id AND t.id = pt.task_id
        WHERE pt.org_id = ${ctx.orgId}::uuid
          AND pt.project_id = ${project.id}::uuid
          AND t.status NOT IN ('done', 'cancelled')
        ORDER BY
          CASE WHEN t.due IS NOT NULL AND t.due < pg_catalog.now() THEN 0 ELSE 1 END ASC,
          CASE pt.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END ASC,
          t.due ASC NULLS LAST,
          t.updated_at DESC,
          t.id ASC
        LIMIT ${PROJECT_DELIVERY_INSIGHTS_TASK_SAMPLE_LIMIT + 1}`.execute(ctx.trx),
      sql<{
        id: string;
        repo_full_name: string;
        external_number: number;
        external_title: string;
        external_state: string;
        tainted: boolean;
        age_days: string;
      }>`
        SELECT
          g.id,
          g.repo_full_name,
          g.external_number,
          g.external_title,
          g.external_state,
          g.tainted,
          pg_catalog.floor(
            GREATEST(
              0,
              EXTRACT(EPOCH FROM (pg_catalog.now() - COALESCE(g.last_remote_event_at, g.updated_at, g.created_at))) / 86400
            )
          )::text AS age_days
        FROM ludy_projects.github_task_link g
        JOIN ludy_kernel.task t
          ON t.org_id = g.org_id AND t.id = g.task_id
        WHERE g.org_id = ${ctx.orgId}::uuid
          AND g.project_id = ${project.id}::uuid
          AND g.kind = 'pull_request'
          AND g.external_state IN ('open', 'draft')
          AND t.status NOT IN ('done', 'cancelled')
          AND COALESCE(g.last_remote_event_at, g.updated_at, g.created_at)
              < (pg_catalog.now() - (${String(PROJECT_DELIVERY_STALLED_PR_DAYS)} || ' days')::interval)
        ORDER BY COALESCE(g.last_remote_event_at, g.updated_at, g.created_at) ASC, g.id ASC
        LIMIT ${PROJECT_DELIVERY_INSIGHTS_PR_SAMPLE_LIMIT + 1}`.execute(ctx.trx),
    ]);

    const truncated =
      taskRows.length > PROJECT_DELIVERY_INSIGHTS_TASK_SAMPLE_LIMIT ||
      prRows.length > PROJECT_DELIVERY_INSIGHTS_PR_SAMPLE_LIMIT;

    const riskTasks: ProjectDeliveryInsightsSourceTaskSample[] = taskRows
      .slice(0, PROJECT_DELIVERY_INSIGHTS_TASK_SAMPLE_LIMIT)
      .map((row) => ({
        id: row.id,
        title: row.title,
        tainted: Boolean(row.tainted),
        status: row.status as TaskStatus,
        priority: row.priority as ProjectTaskPriority,
        issueType: row.issue_type as ProjectTaskIssueType,
        due: row.due === null ? null : new Date(row.due).toISOString(),
        blockedCount: Number(row.blocked_count ?? 0),
      }));

    const stalledPrs: ProjectDeliveryInsightsSourceStalledPr[] = prRows
      .slice(0, PROJECT_DELIVERY_INSIGHTS_PR_SAMPLE_LIMIT)
      .map((row) => ({
        id: row.id,
        repoFullName: row.repo_full_name,
        externalNumber: row.external_number,
        externalTitle: row.external_title,
        externalState: row.external_state,
        tainted: Boolean(row.tainted),
        ageDays: Number(row.age_days ?? 0),
      }));

    return {
      project,
      analytics,
      riskTasks,
      stalledPrs,
      truncated,
      aiAllowed: ctx.role !== 'viewer',
      aiStopped: meta?.ai_stopped === true,
      aiBudgetSpent: meta?.budget_spent === true,
    };
  },
});

export const projectDeliveryAnalyticsQueries = [
  projectDeliveryAnalytics,
  projectDeliveryInsightsSource,
];
