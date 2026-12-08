// SPDX-License-Identifier: AGPL-3.0-only
// Per-project deliverable milestones (#6339, parent #6290, ADR-0064).
// All writes run through Runtime.execute() under project-owner / org-owner / org-admin authorization
// and compute progress counts strictly under caller RLS (le_scope + private_project_scope).
import { sql } from 'kysely';
import {
  PROJECT_MILESTONES_ACTIVE_MAX,
  REBALANCE_AT,
  auditValue,
  keyBetween,
  spreadKeys,
  tableWrite,
  zProjectMilestoneCreateInput,
  zProjectMilestoneDeleteInput,
  zProjectMilestoneUpdateInput,
  zProjectMilestonesListInput,
  type ProjectMilestone,
  type ProjectMilestoneDeleteResult,
  type ProjectMilestoneMutateResult,
  type ProjectMilestoneStatus,
  type ProjectMilestonesListResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';
import { loadProjectAlignedGoalsSummary } from './goals.ts';
import { projectsManifest } from './manifest.ts';
import { READERS, WRITERS, assertCanManage, assertNotArchived, descriptionOf, loadProject, userOf, type Trx } from './shared.ts';

const TABLES = projectsManifest.tables;
const PROJECT_MILESTONE = TABLES.ludy_projects.project_milestone;

const projectTarget = (input: { projectId: string }) => ({ type: 'projects.project', id: input.projectId });

const milestoneNotFound = () => new DomainError('MILESTONE_NOT_FOUND', 404, 'Không tìm thấy cột mốc này trong dự án');

interface MilestoneRow {
  id: string;
  project_id: string;
  name: string;
  description: string | null;
  target_on: string | null;
  status: ProjectMilestoneStatus;
  sort_key: string;
  created_at: Date | string;
  updated_at: Date | string;
}

interface MilestoneCountRow {
  milestone_id: string;
  task_count: number;
  done_task_count: number;
}

function toMilestoneView(row: MilestoneRow, counts?: MilestoneCountRow): ProjectMilestone {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    description: row.description,
    targetOn: row.target_on,
    status: row.status,
    sortKey: row.sort_key,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    taskCount: counts?.task_count ?? 0,
    doneTaskCount: counts?.done_task_count ?? 0,
  };
}

/** Loads visible task counts per milestone via caller-scoped ludy_kernel.task RLS. */
export async function loadMilestoneTaskCounts(
  trx: Trx,
  orgId: string,
  projectId: string,
  milestoneIds?: readonly string[],
): Promise<Map<string, MilestoneCountRow>> {
  if (milestoneIds !== undefined && milestoneIds.length === 0) return new Map();
  const filterByIds =
    milestoneIds !== undefined ? sql`AND pt.milestone_id = ANY(${[...milestoneIds]}::uuid[])` : sql`AND pt.milestone_id IS NOT NULL`;
  const { rows } = await sql<MilestoneCountRow>`
    SELECT pt.milestone_id,
           pg_catalog.count(t.id)::int AS task_count,
           pg_catalog.count(t.id) FILTER (WHERE t.status = 'done')::int AS done_task_count
      FROM ludy_projects.project_task pt
      JOIN ludy_kernel.task t
        ON t.org_id = pt.org_id
       AND t.id = pt.task_id
     WHERE pt.org_id = ${orgId}::uuid
       AND pt.project_id = ${projectId}::uuid
       ${filterByIds}
     GROUP BY pt.milestone_id`.execute(trx);
  return new Map(rows.map((r) => [r.milestone_id, r]));
}

export async function loadProjectMilestones(
  trx: Trx,
  orgId: string,
  projectId: string,
  includeArchived = false,
): Promise<ProjectMilestone[]> {
  let q = trx
    .selectFrom('ludy_projects.project_milestone')
    .select(['id', 'project_id', 'name', 'description', 'target_on', 'status', 'sort_key', 'created_at', 'updated_at'])
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId);
  if (!includeArchived) {
    q = q.where('status', '<>', 'archived');
  }
  const rows = await q.orderBy('sort_key', 'asc').orderBy('id', 'asc').execute();
  if (rows.length === 0) return [];
  const countsById = await loadMilestoneTaskCounts(
    trx,
    orgId,
    projectId,
    rows.map((r) => r.id),
  );
  return rows.map((row) => toMilestoneView(row, countsById.get(row.id)));
}

/** Validates a milestone belongs to the target project and returns its display name. */
export async function validateProjectMilestone(
  trx: Trx,
  orgId: string,
  projectId: string,
  milestoneId: string,
  rejectArchived: boolean,
): Promise<{ id: string; name: string; status: ProjectMilestoneStatus }> {
  const row = await trx
    .selectFrom('ludy_projects.project_milestone')
    .select(['id', 'name', 'status'])
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('id', '=', milestoneId)
    .executeTakeFirst();
  if (!row) throw milestoneNotFound();
  if (rejectArchived && row.status === 'archived') {
    throw new DomainError('MILESTONE_ARCHIVED', 409, 'Không thể gán việc vào cột mốc đã lưu trữ');
  }
  return row;
}

async function nextMilestoneSortKey(
  ctx: CommandContext,
  projectId: string,
  existing: ReadonlyArray<{ id: string; sort_key: string }>,
): Promise<string> {
  const last = existing.length > 0 ? existing[existing.length - 1]!.sort_key : null;
  if (last === null || last.length < REBALANCE_AT) {
    const candidate = keyBetween(last, null);
    if (candidate.length <= REBALANCE_AT && (last === null || last < candidate)) {
      return candidate;
    }
  }
  const keys = spreadKeys(existing.length);
  if (existing.length > 0) {
    const ids = existing.map((m) => m.id);
    await sql`UPDATE ludy_projects.project_milestone AS pm
      SET sort_key = v.key,
          updated_at = ${ctx.now}
      FROM pg_catalog.unnest(${ids}::uuid[], ${keys}::text[]) AS v(id, key)
     WHERE pm.org_id = ${ctx.orgId}::uuid
       AND pm.project_id = ${projectId}::uuid
       AND pm.id = v.id`.execute(ctx.trx);
  }
  const latest = keys.length > 0 ? (keys[keys.length - 1] ?? null) : null;
  return keyBetween(latest, null);
}

export const projectMilestoneList = defineQuery({
  name: 'projects.milestone.list',
  input: zProjectMilestonesListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectMilestonesListResult> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const [rawMilestones, goalSummary] = await Promise.all([
      loadProjectMilestones(ctx.trx, ctx.orgId, project.id, input.includeArchived ?? false),
      loadProjectAlignedGoalsSummary(ctx, project.id),
    ]);
    const milestones = goalSummary.goalsEnabled
      ? rawMilestones.map((m) => ({ ...m, goals: goalSummary.milestoneGoals.get(m.id) ?? [] }))
      : rawMilestones;
    return { projectId: project.id, milestones };
  },
});

export const projectMilestoneCreate = defineCommand({
  name: 'projects.milestone.create',
  input: zProjectMilestoneCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_milestone', [
      'org_id',
      'project_id',
      'name',
      'description',
      'target_on',
      'status',
      'sort_key',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectMilestoneMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_milestone')
      .select(['id', 'name', 'status', 'sort_key'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .orderBy('sort_key', 'asc')
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();

    const active = existing.filter((m) => m.status !== 'archived');
    if (active.length >= PROJECT_MILESTONES_ACTIVE_MAX) {
      throw new DomainError('PROJECT_MILESTONES_MAX', 422, 'Mỗi dự án tối đa 50 cột mốc đang hoạt động');
    }
    const lowerName = input.name.toLowerCase();
    if (active.some((m) => m.name.toLowerCase() === lowerName)) {
      throw new DomainError('PROJECT_MILESTONE_DUPLICATE', 409, 'Tên cột mốc đã tồn tại trong dự án');
    }

    const sortKey = await nextMilestoneSortKey(ctx, project.id, existing);
    const created = await ctx.trx
      .insertInto('ludy_projects.project_milestone')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        name: input.name,
        description: descriptionOf(input.description),
        target_on: input.targetOn ?? null,
        status: 'open',
        sort_key: sortKey,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'project_id', 'name', 'description', 'target_on', 'status', 'sort_key', 'created_at', 'updated_at'])
      .executeTakeFirstOrThrow();

    const milestone = toMilestoneView(created);
    ctx.audit({
      projectId: project.id,
      milestoneId: milestone.id,
      name: auditValue(PROJECT_MILESTONE, 'name', milestone.name),
      description: auditValue(PROJECT_MILESTONE, 'description', milestone.description),
      targetOn: milestone.targetOn,
      status: milestone.status,
    });
    await ctx.emit('projects.milestone.created', { projectId: project.id, milestoneId: milestone.id });
    await ctx.activity('projects.project', project.id, 'projects.milestone.created', 'Tạo cột mốc mới');
    return { milestone };
  },
});

export const projectMilestoneUpdate = defineCommand({
  name: 'projects.milestone.update',
  input: zProjectMilestoneUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_milestone', ['name', 'description', 'target_on', 'status', 'updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectMilestoneMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_milestone')
      .select(['id', 'project_id', 'name', 'description', 'target_on', 'status', 'sort_key', 'created_at', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .forUpdate()
      .execute();

    const current = existing.find((m) => m.id === input.milestoneId);
    if (!current) throw milestoneNotFound();

    const nextName = input.name !== undefined ? input.name : current.name;
    const nextDescription = input.description !== undefined ? descriptionOf(input.description) : current.description;
    const nextTargetOn = input.targetOn !== undefined ? input.targetOn : current.target_on;
    const nextStatus = input.status !== undefined ? input.status : current.status;

    if (nextStatus !== 'archived') {
      const otherActive = existing.filter((m) => m.id !== current.id && m.status !== 'archived');
      if (current.status === 'archived' && otherActive.length >= PROJECT_MILESTONES_ACTIVE_MAX) {
        throw new DomainError('PROJECT_MILESTONES_MAX', 422, 'Mỗi dự án tối đa 50 cột mốc đang hoạt động');
      }
      const lowerNext = nextName.toLowerCase();
      if (otherActive.some((m) => m.name.toLowerCase() === lowerNext)) {
        throw new DomainError('PROJECT_MILESTONE_DUPLICATE', 409, 'Tên cột mốc đã tồn tại trong dự án');
      }
    }

    const updated = await ctx.trx
      .updateTable('ludy_projects.project_milestone')
      .set({
        name: nextName,
        description: nextDescription,
        target_on: nextTargetOn,
        status: nextStatus,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', current.id)
      .returning(['id', 'project_id', 'name', 'description', 'target_on', 'status', 'sort_key', 'created_at', 'updated_at'])
      .executeTakeFirstOrThrow();

    const countsById = await loadMilestoneTaskCounts(ctx.trx, ctx.orgId, project.id, [updated.id]);
    const milestone = toMilestoneView(updated, countsById.get(updated.id));
    ctx.audit({
      projectId: project.id,
      milestoneId: milestone.id,
      ...(input.name !== undefined ? { name: auditValue(PROJECT_MILESTONE, 'name', milestone.name) } : {}),
      ...(input.description !== undefined
        ? { description: auditValue(PROJECT_MILESTONE, 'description', milestone.description) }
        : {}),
      ...(input.targetOn !== undefined ? { targetOn: milestone.targetOn } : {}),
      ...(input.status !== undefined ? { status: milestone.status } : {}),
    });
    await ctx.emit('projects.milestone.updated', {
      projectId: project.id,
      milestoneId: milestone.id,
      status: milestone.status,
      previousStatus: current.status,
    });
    return { milestone };
  },
});

export const projectMilestoneDelete = defineCommand({
  name: 'projects.milestone.delete',
  input: zProjectMilestoneDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_milestone', ['org_id', 'project_id', 'id']),
    tableWrite(TABLES, 'ludy_projects', 'project_task', ['milestone_id']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectMilestoneDeleteResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    await ctx.trx
      .updateTable('ludy_projects.project_task')
      .set({ milestone_id: null })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('milestone_id', '=', input.milestoneId)
      .execute();

    const deletedRows = await ctx.trx
      .deleteFrom('ludy_projects.project_milestone')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.milestoneId)
      .returning('id')
      .execute();

    const deleted = deletedRows.length > 0;
    ctx.audit({ projectId: project.id, milestoneId: input.milestoneId, deleted });
    if (deleted) {
      await ctx.emit('projects.milestone.deleted', { projectId: project.id, milestoneId: input.milestoneId });
      await ctx.activity('projects.project', project.id, 'projects.milestone.deleted', 'Xóa cột mốc');
    }
    return { projectId: project.id, milestoneId: input.milestoneId, deleted };
  },
});

export const projectMilestoneCommands = [
  projectMilestoneCreate,
  projectMilestoneUpdate,
  projectMilestoneDelete,
];

export const projectMilestoneQueries = [
  projectMilestoneList,
];
