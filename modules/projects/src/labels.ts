// SPDX-License-Identifier: AGPL-3.0-only
// Scoped per-project labels and task software-core metadata (#6339, parent #6290, ADR-0064).
// Labels stay strictly internal to each project, counts obey caller le_scope RLS, and
// task metadata updates enforce TASK_CHECKED_OUT and same-project FK integrity.
import { sql } from 'kysely';
import {
  PROJECT_LABELS_MAX,
  PROJECT_TASK_LABELS_MAX,
  auditValue,
  tableWrite,
  zProjectLabelCreateInput,
  zProjectLabelDeleteInput,
  zProjectLabelUpdateInput,
  zProjectLabelsListInput,
  zProjectTaskSetMetadataInput,
  type ProjectLabel,
  type ProjectLabelColorToken,
  type ProjectLabelDeleteResult,
  type ProjectLabelMutateResult,
  type ProjectLabelSummary,
  type ProjectLabelsListResult,
  type ProjectTaskIssueType,
  type ProjectTaskPriority,
  type ProjectTaskSetMetadataResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { projectsManifest } from './manifest.ts';
import { validateProjectMilestone } from './milestones.ts';
import { READERS, WRITERS, assertNotArchived, assertTaskNotCheckedOut, descriptionOf, loadProject, taskNotFound, userOf, type Trx } from './shared.ts';

const TABLES = projectsManifest.tables;
const PROJECT_LABEL = TABLES.ludy_projects.project_label;

const projectTarget = (input: { projectId: string }) => ({ type: 'projects.project', id: input.projectId });

const labelNotFound = () => new DomainError('LABEL_NOT_FOUND', 404, 'Không tìm thấy nhãn này trong dự án');

interface LabelRow {
  id: string;
  project_id: string;
  name: string;
  color_token: ProjectLabelColorToken;
  description: string | null;
  created_at: Date | string;
}

function toLabelView(row: LabelRow, taskCount = 0): ProjectLabel {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    colorToken: row.color_token,
    description: row.description,
    createdAt: new Date(row.created_at).toISOString(),
    taskCount,
  };
}

/** Loads visible task counts per label via caller-scoped ludy_kernel.task RLS. */
async function loadLabelTaskCounts(
  trx: Trx,
  orgId: string,
  projectId: string,
  labelIds?: readonly string[],
): Promise<Map<string, number>> {
  if (labelIds !== undefined && labelIds.length === 0) return new Map();
  const filterByIds = labelIds !== undefined ? sql`AND ptl.label_id = ANY(${[...labelIds]}::uuid[])` : sql``;
  const { rows } = await sql<{ label_id: string; task_count: number }>`
    SELECT ptl.label_id,
           pg_catalog.count(t.id)::int AS task_count
      FROM ludy_projects.project_task_label ptl
      JOIN ludy_projects.project_task pt
        ON pt.org_id = ptl.org_id
       AND pt.project_id = ptl.project_id
       AND pt.id = ptl.project_task_id
      JOIN ludy_kernel.task t
        ON t.org_id = pt.org_id
       AND t.id = pt.task_id
     WHERE ptl.org_id = ${orgId}::uuid
       AND ptl.project_id = ${projectId}::uuid
       ${filterByIds}
     GROUP BY ptl.label_id`.execute(trx);
  return new Map(rows.map((r) => [r.label_id, r.task_count]));
}

export async function loadProjectLabels(trx: Trx, orgId: string, projectId: string): Promise<ProjectLabel[]> {
  const rows = await trx
    .selectFrom('ludy_projects.project_label')
    .select(['id', 'project_id', 'name', 'color_token', 'description', 'created_at'])
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();
  if (rows.length === 0) return [];
  const counts = await loadLabelTaskCounts(
    trx,
    orgId,
    projectId,
    rows.map((r) => r.id),
  );
  return rows.map((row) => toLabelView(row, counts.get(row.id) ?? 0));
}

/** Bulk-hydrates assigned label badges for a page of project_task IDs without N+1 queries. */
export async function loadTaskLabelsMap(
  trx: Trx,
  orgId: string,
  projectId: string,
  projectTaskIds: readonly string[],
): Promise<Map<string, ProjectLabelSummary[]>> {
  const result = new Map<string, ProjectLabelSummary[]>();
  if (projectTaskIds.length === 0) return result;
  const { rows } = await sql<{
    project_task_id: string;
    id: string;
    name: string;
    color_token: ProjectLabelColorToken;
  }>`
    SELECT ptl.project_task_id,
           pl.id,
           pl.name,
           pl.color_token
      FROM ludy_projects.project_task_label ptl
      JOIN ludy_projects.project_label pl
        ON pl.org_id = ptl.org_id
       AND pl.project_id = ptl.project_id
       AND pl.id = ptl.label_id
     WHERE ptl.org_id = ${orgId}::uuid
       AND ptl.project_id = ${projectId}::uuid
       AND ptl.project_task_id = ANY(${[...projectTaskIds]}::uuid[])
     ORDER BY pl.created_at ASC, pl.id ASC`.execute(trx);
  for (const r of rows) {
    const list = result.get(r.project_task_id) ?? [];
    list.push({ id: r.id, name: r.name, colorToken: r.color_token });
    result.set(r.project_task_id, list);
  }
  return result;
}

/** Deduplicates, caps at PROJECT_TASK_LABELS_MAX, and confirms all labels belong to the project. */
export async function validateProjectLabelIds(
  trx: Trx,
  orgId: string,
  projectId: string,
  rawLabelIds: readonly string[],
): Promise<string[]> {
  const uniqueIds = [...new Set(rawLabelIds)];
  if (uniqueIds.length > PROJECT_TASK_LABELS_MAX) {
    throw new DomainError('PROJECT_TASK_LABELS_MAX', 422, 'Mỗi việc chỉ gắn tối đa 10 nhãn');
  }
  if (uniqueIds.length === 0) return [];
  const found = await trx
    .selectFrom('ludy_projects.project_label')
    .select('id')
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('id', 'in', uniqueIds)
    .execute();
  if (found.length !== uniqueIds.length) {
    throw labelNotFound();
  }
  return uniqueIds;
}

/** Synchronizes ludy_projects.project_task_label rows for a locked project_task row. */
export async function syncTaskLabels(
  trx: Trx,
  orgId: string,
  projectId: string,
  projectTaskId: string,
  now: Date,
  nextLabelIds: readonly string[],
): Promise<void> {
  // Caller holds FOR UPDATE on the parent project_task / project row; omit FOR UPDATE here because project_task_label revokes UPDATE (#6339).
  const currentRows = await trx
    .selectFrom('ludy_projects.project_task_label')
    .select('label_id')
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('project_task_id', '=', projectTaskId)
    .execute();
  const currentSet = new Set(currentRows.map((r) => r.label_id));
  const nextSet = new Set(nextLabelIds);

  const toDelete = [...currentSet].filter((id) => !nextSet.has(id));
  if (toDelete.length > 0) {
    await trx
      .deleteFrom('ludy_projects.project_task_label')
      .where('org_id', '=', orgId)
      .where('project_id', '=', projectId)
      .where('project_task_id', '=', projectTaskId)
      .where('label_id', 'in', toDelete)
      .execute();
  }

  const toInsert = nextLabelIds.filter((id) => !currentSet.has(id));
  if (toInsert.length > 0) {
    await trx
      .insertInto('ludy_projects.project_task_label')
      .values(
        toInsert.map((labelId) => ({
          org_id: orgId,
          project_id: projectId,
          project_task_id: projectTaskId,
          label_id: labelId,
          created_at: now,
        })),
      )
      .onConflict((oc) => oc.columns(['org_id', 'project_task_id', 'label_id']).doNothing())
      .execute();
  }
}

export const projectLabelList = defineQuery({
  name: 'projects.label.list',
  input: zProjectLabelsListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectLabelsListResult> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const labels = await loadProjectLabels(ctx.trx, ctx.orgId, project.id);
    return { projectId: project.id, labels };
  },
});

export const projectLabelCreate = defineCommand({
  name: 'projects.label.create',
  input: zProjectLabelCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_label', [
      'org_id',
      'project_id',
      'name',
      'color_token',
      'description',
      'created_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectLabelMutateResult> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_label')
      .select(['id', 'name'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .forUpdate()
      .execute();

    if (existing.length >= PROJECT_LABELS_MAX) {
      throw new DomainError('PROJECT_LABELS_MAX', 422, 'Mỗi dự án chỉ tạo tối đa 50 nhãn');
    }
    const lowerName = input.name.toLowerCase();
    if (existing.some((l) => l.name.toLowerCase() === lowerName)) {
      throw new DomainError('PROJECT_LABEL_DUPLICATE', 409, 'Nhãn này đã tồn tại trong dự án');
    }

    const created = await ctx.trx
      .insertInto('ludy_projects.project_label')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        name: input.name,
        color_token: input.colorToken ?? 'neutral',
        description: descriptionOf(input.description),
        created_at: ctx.now,
      })
      .returning(['id', 'project_id', 'name', 'color_token', 'description', 'created_at'])
      .executeTakeFirstOrThrow();

    const label = toLabelView(created, 0);
    ctx.audit({
      projectId: project.id,
      labelId: label.id,
      name: auditValue(PROJECT_LABEL, 'name', label.name),
      colorToken: label.colorToken,
      description: auditValue(PROJECT_LABEL, 'description', label.description),
    });
    await ctx.emit('projects.label.created', { projectId: project.id, labelId: label.id });
    return { label };
  },
});

export const projectLabelUpdate = defineCommand({
  name: 'projects.label.update',
  input: zProjectLabelUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [tableWrite(TABLES, 'ludy_projects', 'project_label', ['name', 'color_token', 'description'])],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectLabelMutateResult> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_label')
      .select(['id', 'project_id', 'name', 'color_token', 'description', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .forUpdate()
      .execute();

    const current = existing.find((l) => l.id === input.labelId);
    if (!current) throw labelNotFound();

    const nextName = input.name !== undefined ? input.name : current.name;
    const nextColorToken = input.colorToken !== undefined ? input.colorToken : current.color_token;
    const nextDescription = input.description !== undefined ? descriptionOf(input.description) : current.description;

    const lowerNext = nextName.toLowerCase();
    if (existing.some((l) => l.id !== current.id && l.name.toLowerCase() === lowerNext)) {
      throw new DomainError('PROJECT_LABEL_DUPLICATE', 409, 'Nhãn này đã tồn tại trong dự án');
    }

    const updated = await ctx.trx
      .updateTable('ludy_projects.project_label')
      .set({
        name: nextName,
        color_token: nextColorToken,
        description: nextDescription,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', current.id)
      .returning(['id', 'project_id', 'name', 'color_token', 'description', 'created_at'])
      .executeTakeFirstOrThrow();

    const counts = await loadLabelTaskCounts(ctx.trx, ctx.orgId, project.id, [updated.id]);
    const label = toLabelView(updated, counts.get(updated.id) ?? 0);
    ctx.audit({
      projectId: project.id,
      labelId: label.id,
      ...(input.name !== undefined ? { name: auditValue(PROJECT_LABEL, 'name', label.name) } : {}),
      ...(input.colorToken !== undefined ? { colorToken: label.colorToken } : {}),
      ...(input.description !== undefined ? { description: auditValue(PROJECT_LABEL, 'description', label.description) } : {}),
    });
    await ctx.emit('projects.label.updated', { projectId: project.id, labelId: label.id });
    return { label };
  },
});

export const projectLabelDelete = defineCommand({
  name: 'projects.label.delete',
  input: zProjectLabelDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_label', ['org_id', 'project_id', 'id']),
    tableWrite(TABLES, 'ludy_projects', 'project_task_label', ['org_id', 'project_id', 'label_id']),
    // AFTER DELETE trigger project_label_prune_issue_templates removes deleted label IDs from project_issue_template.default_label_ids.
    tableWrite(TABLES, 'ludy_projects', 'project_issue_template', ['default_label_ids', 'updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectLabelDeleteResult> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    await ctx.trx
      .deleteFrom('ludy_projects.project_task_label')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('label_id', '=', input.labelId)
      .execute();

    const deletedRows = await ctx.trx
      .deleteFrom('ludy_projects.project_label')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.labelId)
      .returning('id')
      .execute();

    const deleted = deletedRows.length > 0;
    ctx.audit({ projectId: project.id, labelId: input.labelId, deleted });
    if (deleted) {
      await ctx.emit('projects.label.deleted', { projectId: project.id, labelId: input.labelId });
    }
    return { projectId: project.id, labelId: input.labelId, deleted };
  },
});

export const projectTaskSetMetadata = defineCommand({
  name: 'projects.task.set_metadata',
  input: zProjectTaskSetMetadataInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_task', ['priority', 'issue_type', 'milestone_id']),
    tableWrite(TABLES, 'ludy_projects', 'project_task_label', [
      'org_id',
      'project_id',
      'project_task_id',
      'label_id',
      'created_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectTaskSetMetadataResult> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    // Lock kernel task first under caller le_scope + private_project_scope, then project_task.
    const task = await ctx.trx
      .selectFrom('ludy_kernel.task')
      .select(['id', 'checkout_run_id', 'lock_expires_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.taskId)
      .forUpdate()
      .executeTakeFirst();
    if (!task) throw taskNotFound();

    const pt = await ctx.trx
      .selectFrom('ludy_projects.project_task')
      .select(['id', 'priority', 'issue_type', 'milestone_id'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('task_id', '=', input.taskId)
      .forUpdate()
      .executeTakeFirst();
    if (!pt) throw taskNotFound();

    assertTaskNotCheckedOut(task, ctx.now);

    const nextPriority: ProjectTaskPriority = input.priority ?? pt.priority;
    const nextIssueType: ProjectTaskIssueType = input.issueType ?? pt.issue_type;
    const nextMilestoneId = input.milestoneId !== undefined ? input.milestoneId : pt.milestone_id;

    let milestoneName: string | null = null;
    if (nextMilestoneId !== null) {
      const rejectArchived = input.milestoneId !== undefined && input.milestoneId !== pt.milestone_id;
      const ms = await validateProjectMilestone(ctx.trx, ctx.orgId, project.id, nextMilestoneId, rejectArchived);
      milestoneName = ms.name;
    }

    if (
      nextPriority !== pt.priority ||
      nextIssueType !== pt.issue_type ||
      nextMilestoneId !== pt.milestone_id
    ) {
      await ctx.trx
        .updateTable('ludy_projects.project_task')
        .set({
          priority: nextPriority,
          issue_type: nextIssueType,
          milestone_id: nextMilestoneId,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', pt.id)
        .execute();
    }

    if (input.labelIds !== undefined) {
      const validLabelIds = await validateProjectLabelIds(ctx.trx, ctx.orgId, project.id, input.labelIds);
      await syncTaskLabels(ctx.trx, ctx.orgId, project.id, pt.id, ctx.now, validLabelIds);
    }

    const labelsByTask = await loadTaskLabelsMap(ctx.trx, ctx.orgId, project.id, [pt.id]);
    const labels = labelsByTask.get(pt.id) ?? [];

    ctx.audit({
      projectId: project.id,
      taskId: input.taskId,
      priority: nextPriority,
      issueType: nextIssueType,
      milestoneId: nextMilestoneId,
      labelIds: labels.map((l) => l.id),
    });
    await ctx.emit('projects.task.metadata_updated', {
      projectId: project.id,
      taskId: input.taskId,
      priority: nextPriority,
      priorityChanged: nextPriority !== pt.priority,
      issueType: nextIssueType,
      milestoneId: nextMilestoneId,
    });

    return {
      projectId: project.id,
      taskId: input.taskId,
      priority: nextPriority,
      issueType: nextIssueType,
      milestoneId: nextMilestoneId,
      milestoneName,
      labels,
    };
  },
});

export const projectLabelCommands = [
  projectLabelCreate,
  projectLabelUpdate,
  projectLabelDelete,
  projectTaskSetMetadata,
];

export const projectLabelQueries = [
  projectLabelList,
];
