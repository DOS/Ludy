// SPDX-License-Identifier: AGPL-3.0-only
// Real 1-level sub-issues on ludy_projects.project_task.parent_project_task_id (#6340, parent #6290, ADR-0064).
// Zero DDL on ludy_kernel.task; composite FK enforces same-project isolation, trigger + row-locked checks
// enforce depth <= 1, and rollup counts join ludy_kernel.task inside caller RLS so le_scope stays airtight.
import { sql } from 'kysely';
import {
  PROJECT_TASK_SUB_ISSUES_MAX,
  formatProjectTaskKey,
  tableWrite,
  zProjectTaskCreateSubIssueInput,
  zProjectTaskListSubIssuesInput,
  zProjectTaskSetParentInput,
  type ProjectSubIssue,
  type ProjectSubIssueParentRef,
  type ProjectTaskCreateSubIssueResult,
  type ProjectTaskIssueType,
  type ProjectTaskListSubIssuesResult,
  type ProjectTaskPriority,
  type ProjectTaskSetParentResult,
  type ProjectTaskCard,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { loadProjectColumns, resolveTaskColumnId } from './columns.ts';
import { isValidScheduleRange } from './domain/timeline.ts';
import { allocateProjectTaskNumber } from './github.ts';
import { syncTaskLabels, validateProjectLabelIds } from './labels.ts';
import { projectsManifest } from './manifest.ts';
import { validateProjectMilestone } from './milestones.ts';
import { READERS, WRITERS, assertNotArchived, assertTaskNotCheckedOut, loadProject, taskNotFound, userOf, type Trx } from './shared.ts';

const TABLES = projectsManifest.tables;

const projectTarget = (input: { projectId: string }) => ({ type: 'projects.project', id: input.projectId });

export interface BoardTaskSoftwareCounts {
  subIssueCounts: Map<string, { total: number; done: number }>;
  attachmentCounts: Map<string, number>;
  parentTaskIdByPtId: Map<string, string>;
}

/** Loads le_scope-safe sub-issue rollups, attachment counts, and visible parent kernel task IDs for board cards. */
export async function loadTaskAttachmentAndSubIssueStats(
  trx: Trx,
  orgId: string,
  projectId: string,
  projectTaskIds: readonly string[],
  parentProjectTaskIds: readonly string[],
): Promise<BoardTaskSoftwareCounts> {
  const subIssueCounts = new Map<string, { total: number; done: number }>();
  const attachmentCounts = new Map<string, number>();
  const parentTaskIdByPtId = new Map<string, string>();
  if (projectTaskIds.length === 0) {
    return { subIssueCounts, attachmentCounts, parentTaskIdByPtId };
  }

  const uniqueParentPtIds = [...new Set(parentProjectTaskIds)];
  const [subRows, attRows, parentRows] = await Promise.all([
    sql<{ parent_id: string; total_count: number; done_count: number }>`
      SELECT child.parent_project_task_id AS parent_id,
             pg_catalog.count(t.id)::int AS total_count,
             pg_catalog.count(t.id) FILTER (WHERE t.status = 'done')::int AS done_count
        FROM ludy_projects.project_task child
        JOIN ludy_kernel.task t
          ON t.org_id = child.org_id
         AND t.id = child.task_id
       WHERE child.org_id = ${orgId}::uuid
         AND child.project_id = ${projectId}::uuid
         AND child.parent_project_task_id = ANY(${[...projectTaskIds]}::uuid[])
       GROUP BY child.parent_project_task_id`.execute(trx),
    sql<{ project_task_id: string; n: number }>`
      SELECT ta.project_task_id,
             pg_catalog.count(*)::int AS n
        FROM ludy_projects.task_attachment ta
       WHERE ta.org_id = ${orgId}::uuid
         AND ta.project_id = ${projectId}::uuid
         AND ta.project_task_id = ANY(${[...projectTaskIds]}::uuid[])
       GROUP BY ta.project_task_id`.execute(trx),
    uniqueParentPtIds.length > 0
      ? sql<{ id: string; task_id: string }>`
          SELECT pt.id, pt.task_id
            FROM ludy_projects.project_task pt
            JOIN ludy_kernel.task t
              ON t.org_id = pt.org_id
             AND t.id = pt.task_id
           WHERE pt.org_id = ${orgId}::uuid
             AND pt.project_id = ${projectId}::uuid
             AND pt.id = ANY(${uniqueParentPtIds}::uuid[])`.execute(trx)
      : Promise.resolve({ rows: [] as Array<{ id: string; task_id: string }> }),
  ]);

  for (const r of subRows.rows) {
    subIssueCounts.set(r.parent_id, { total: r.total_count, done: r.done_count });
  }
  for (const r of attRows.rows) {
    attachmentCounts.set(r.project_task_id, r.n);
  }
  for (const r of parentRows.rows) {
    parentTaskIdByPtId.set(r.id, r.task_id);
  }
  return { subIssueCounts, attachmentCounts, parentTaskIdByPtId };
}

export const projectTaskListSubIssues = defineQuery({
  name: 'projects.task.list_sub_issues',
  input: zProjectTaskListSubIssuesInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectTaskListSubIssuesResult> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);

    const visibleTask = await ctx.trx
      .selectFrom('ludy_kernel.task')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.taskId)
      .executeTakeFirst();
    if (!visibleTask) throw taskNotFound();

    const pt = await ctx.trx
      .selectFrom('ludy_projects.project_task')
      .select(['id', 'task_id', 'parent_project_task_id'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('task_id', '=', input.taskId)
      .executeTakeFirst();
    if (!pt) throw taskNotFound();

    const binding = await ctx.trx
      .selectFrom('ludy_projects.github_project_binding')
      .select(['github_enabled', 'task_key_prefix'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .executeTakeFirst();
    const githubEnabled = Boolean(binding?.github_enabled);
    const taskKeyPrefix = githubEnabled ? (binding?.task_key_prefix ?? null) : null;

    let parent: ProjectSubIssueParentRef | null = null;
    if (pt.parent_project_task_id !== null) {
      const parentRow = await ctx.trx
        .selectFrom('ludy_projects.project_task as ppt')
        .innerJoin('ludy_kernel.task as pk', (join) => join.onRef('pk.org_id', '=', 'ppt.org_id').onRef('pk.id', '=', 'ppt.task_id'))
        .select(['ppt.id as project_task_id', 'ppt.task_id', 'ppt.task_number', 'pk.title', 'pk.status'])
        .where('ppt.org_id', '=', ctx.orgId)
        .where('ppt.project_id', '=', project.id)
        .where('ppt.id', '=', pt.parent_project_task_id)
        .executeTakeFirst();
      if (parentRow) {
        const pNum = githubEnabled ? parentRow.task_number : null;
        parent = {
          projectTaskId: parentRow.project_task_id,
          taskId: parentRow.task_id,
          title: parentRow.title,
          status: parentRow.status as ProjectTaskCard['status'],
          taskNumber: pNum,
          taskKey: githubEnabled ? formatProjectTaskKey(taskKeyPrefix, pNum) : null,
        };
      }
    }

    const childRows = await ctx.trx
      .selectFrom('ludy_projects.project_task as child')
      .innerJoin('ludy_kernel.task as t', (join) => join.onRef('t.org_id', '=', 'child.org_id').onRef('t.id', '=', 'child.task_id'))
      .select([
        'child.id as project_task_id',
        'child.task_id',
        'child.project_id',
        'child.parent_project_task_id',
        'child.priority',
        'child.issue_type',
        'child.task_number',
        'child.sort_key',
        'child.created_at',
        't.title',
        't.tainted',
        't.status',
        't.assignee_position_id',
        't.due',
        sql<boolean>`(t.checkout_run_id IS NOT NULL AND t.lock_expires_at > pg_catalog.now())`.as('checked_out'),
      ])
      .where('child.org_id', '=', ctx.orgId)
      .where('child.project_id', '=', project.id)
      .where('child.parent_project_task_id', '=', pt.id)
      .orderBy(sql`child.sort_key ASC NULLS LAST`)
      .orderBy('t.created_at', 'asc')
      .orderBy('t.id', 'asc')
      .execute();

    const subIssues: ProjectSubIssue[] = childRows.map((c) => {
      const cNum = githubEnabled ? c.task_number : null;
      return {
        projectTaskId: c.project_task_id,
        taskId: c.task_id,
        projectId: c.project_id,
        parentProjectTaskId: pt.id,
        parentTaskId: pt.task_id,
        title: c.title,
        tainted: c.tainted,
        status: c.status as ProjectTaskCard['status'],
        priority: c.priority as ProjectTaskPriority,
        issueType: c.issue_type as ProjectTaskIssueType,
        taskNumber: cNum,
        taskKey: githubEnabled ? formatProjectTaskKey(taskKeyPrefix, cNum) : null,
        assigneePositionId: c.assignee_position_id,
        due: c.due === null ? null : new Date(c.due).toISOString(),
        checkedOut: Boolean(c.checked_out),
        sortKey: c.sort_key ?? '',
        createdAt: new Date(c.created_at).toISOString(),
      };
    });

    const subIssueDoneCount = subIssues.filter((s) => s.status === 'done').length;
    return {
      projectId: project.id,
      projectTaskId: pt.id,
      taskId: pt.task_id,
      parent,
      subIssues,
      subIssueCount: subIssues.length,
      subIssueDoneCount,
    };
  },
});

export const projectTaskCreateSubIssue = defineCommand({
  name: 'projects.task.create_sub_issue',
  input: zProjectTaskCreateSubIssueInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // Calls kernel.task.create via ctx.run so omits writes declaration (human-only command).
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectTaskCreateSubIssueResult> => {
    const userId = userOf(ctx.actor);
    if (!isValidScheduleRange(input.startOn ?? null, input.due ?? null)) {
      throw new DomainError('INVALID_DATE_RANGE', 422, 'Ngày bắt đầu không được sau hạn hoàn thành');
    }

    const preview = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertNotArchived(preview);

    const previewParentTask = await ctx.trx
      .selectFrom('ludy_kernel.task')
      .select(['id', 'checkout_run_id', 'lock_expires_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.parentTaskId)
      .executeTakeFirst();
    if (!previewParentTask) throw taskNotFound();

    const previewParentPt = await ctx.trx
      .selectFrom('ludy_projects.project_task')
      .select(['id', 'parent_project_task_id', 'milestone_id'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', preview.id)
      .where('task_id', '=', input.parentTaskId)
      .executeTakeFirst();
    if (!previewParentPt) throw taskNotFound();
    assertTaskNotCheckedOut(previewParentTask, ctx.now);

    if (previewParentPt.parent_project_task_id !== null) {
      throw new DomainError('SUB_ISSUE_DEPTH_EXCEEDED', 422, 'Không thể tạo việc con dưới một việc con khác (tối đa 1 cấp)');
    }

    const previewCount = await ctx.trx
      .selectFrom('ludy_projects.project_task')
      .select(({ fn }) => fn.countAll<string>().as('n'))
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', preview.id)
      .where('parent_project_task_id', '=', previewParentPt.id)
      .executeTakeFirst();
    if (Number(previewCount?.n ?? 0) >= PROJECT_TASK_SUB_ISSUES_MAX) {
      throw new DomainError('PROJECT_TASK_SUB_ISSUES_MAX', 422, 'Mỗi việc cha tối đa 100 việc con');
    }

    const milestoneId = input.milestoneId ?? null;
    if (milestoneId !== null) {
      await validateProjectMilestone(ctx.trx, ctx.orgId, preview.id, milestoneId, true);
    }
    if (input.labelIds !== undefined) {
      await validateProjectLabelIds(ctx.trx, ctx.orgId, preview.id, input.labelIds);
    }

    const effectiveStatus = input.status ?? 'todo';
    const assigneePositionId = input.assigneePositionId ?? null;
    const { taskId } = await ctx.run<{ taskId: string }>('kernel.task.create', {
      title: input.title,
      ...(input.description !== undefined ? { description: input.description } : {}),
      assigneePositionId,
      ...(input.due !== undefined ? { due: input.due } : {}),
    });

    if (effectiveStatus !== 'todo') {
      await ctx.run('kernel.task.set_status', { id: taskId, status: effectiveStatus });
    }

    // Lock project, parent kernel task, and parent project_task after kernel.task.create to avoid lock inversion.
    const row = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(row);

    const parentTask = await ctx.trx
      .selectFrom('ludy_kernel.task')
      .select(['id', 'checkout_run_id', 'lock_expires_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.parentTaskId)
      .forUpdate()
      .executeTakeFirst();
    if (!parentTask) throw taskNotFound();

    const parentPt = await ctx.trx
      .selectFrom('ludy_projects.project_task')
      .select(['id', 'parent_project_task_id'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', row.id)
      .where('task_id', '=', input.parentTaskId)
      .forUpdate()
      .executeTakeFirst();
    if (!parentPt) throw taskNotFound();
    assertTaskNotCheckedOut(parentTask, ctx.now);

    if (parentPt.parent_project_task_id !== null) {
      throw new DomainError('SUB_ISSUE_DEPTH_EXCEEDED', 422, 'Không thể tạo việc con dưới một việc con khác (tối đa 1 cấp)');
    }

    const lockedCount = await ctx.trx
      .selectFrom('ludy_projects.project_task')
      .select(({ fn }) => fn.countAll<string>().as('n'))
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', row.id)
      .where('parent_project_task_id', '=', parentPt.id)
      .executeTakeFirst();
    if (Number(lockedCount?.n ?? 0) >= PROJECT_TASK_SUB_ISSUES_MAX) {
      throw new DomainError('PROJECT_TASK_SUB_ISSUES_MAX', 422, 'Mỗi việc cha tối đa 100 việc con');
    }

    const columns = await loadProjectColumns(ctx.trx, ctx.orgId, row.id, false);
    const columnId = columns.length > 0 ? resolveTaskColumnId(columns, null, effectiveStatus) : null;
    const taskNumber = await allocateProjectTaskNumber(ctx.trx, ctx.orgId, row.id, ctx.now);
    const priority: ProjectTaskPriority = input.priority ?? 'none';
    const issueType: ProjectTaskIssueType = input.issueType ?? 'task';
    if (milestoneId !== null) {
      await validateProjectMilestone(ctx.trx, ctx.orgId, row.id, milestoneId, true);
    }
    const validLabelIds =
      input.labelIds !== undefined ? await validateProjectLabelIds(ctx.trx, ctx.orgId, row.id, input.labelIds) : [];

    const insertedPt = await ctx.trx
      .insertInto('ludy_projects.project_task')
      .values({
        org_id: ctx.orgId,
        project_id: row.id,
        task_id: taskId,
        task_number: taskNumber,
        column_id: columnId,
        start_on: input.startOn ?? null,
        priority,
        issue_type: issueType,
        milestone_id: milestoneId,
        parent_project_task_id: parentPt.id,
        added_by: userId,
        created_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    if (validLabelIds.length > 0) {
      await syncTaskLabels(ctx.trx, ctx.orgId, row.id, insertedPt.id, ctx.now, validLabelIds);
    }

    ctx.audit({
      projectId: row.id,
      parentTaskId: input.parentTaskId,
      parentProjectTaskId: parentPt.id,
      taskId,
      projectTaskId: insertedPt.id,
      priority,
      issueType,
    });
    await ctx.emit('projects.task.sub_issue.created', {
      projectId: row.id,
      parentTaskId: input.parentTaskId,
      taskId,
    });
    await ctx.activity('projects.project', row.id, 'projects.task.sub_issue.created', 'Tạo việc con mới');
    return {
      projectId: row.id,
      parentTaskId: input.parentTaskId,
      parentProjectTaskId: parentPt.id,
      taskId,
      projectTaskId: insertedPt.id,
    };
  },
});

export const projectTaskSetParent = defineCommand({
  name: 'projects.task.set_parent',
  input: zProjectTaskSetParentInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [tableWrite(TABLES, 'ludy_projects', 'project_task', ['parent_project_task_id'])],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectTaskSetParentResult> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    if (input.parentTaskId !== null && input.parentTaskId === input.taskId) {
      throw new DomainError('SUB_ISSUE_SELF_PARENT', 422, 'Không thể gắn công việc làm việc con của chính nó');
    }

    // Lock kernel tasks then project_task rows in deterministic UUID order to prevent deadlocks.
    const targetTaskIds =
      input.parentTaskId !== null ? [input.taskId, input.parentTaskId].sort() : [input.taskId];
    const kernelTasks = await ctx.trx
      .selectFrom('ludy_kernel.task')
      .select(['id', 'checkout_run_id', 'lock_expires_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', targetTaskIds)
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();
    if (kernelTasks.length !== targetTaskIds.length) {
      throw taskNotFound();
    }

    const ptRows = await ctx.trx
      .selectFrom('ludy_projects.project_task')
      .select(['id', 'task_id', 'parent_project_task_id'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('task_id', 'in', targetTaskIds)
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();
    if (ptRows.length !== targetTaskIds.length) {
      throw taskNotFound();
    }

    for (const kt of kernelTasks) {
      assertTaskNotCheckedOut(kt, ctx.now);
    }

    const childPt = ptRows.find((r) => r.task_id === input.taskId);
    if (!childPt) throw taskNotFound();

    const parentPt = input.parentTaskId !== null ? ptRows.find((r) => r.task_id === input.parentTaskId) : undefined;
    if (input.parentTaskId !== null && !parentPt) {
      throw taskNotFound();
    }

    if (parentPt) {
      if (parentPt.parent_project_task_id !== null) {
        throw new DomainError('SUB_ISSUE_DEPTH_EXCEEDED', 422, 'Không thể gắn việc con dưới một việc con khác (tối đa 1 cấp)');
      }
      const existingChildren = await ctx.trx
        .selectFrom('ludy_projects.project_task')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('parent_project_task_id', '=', childPt.id)
        .limit(1)
        .execute();
      if (existingChildren.length > 0) {
        throw new DomainError('PARENT_HAS_SUB_ISSUES', 422, 'Việc này đã có việc con nên không thể trở thành việc con');
      }
      if (childPt.parent_project_task_id !== parentPt.id) {
        const countRow = await ctx.trx
          .selectFrom('ludy_projects.project_task')
          .select(({ fn }) => fn.countAll<string>().as('n'))
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('parent_project_task_id', '=', parentPt.id)
          .executeTakeFirst();
        if (Number(countRow?.n ?? 0) >= PROJECT_TASK_SUB_ISSUES_MAX) {
          throw new DomainError('PROJECT_TASK_SUB_ISSUES_MAX', 422, 'Mỗi việc cha tối đa 100 việc con');
        }
      }
    }

    const nextParentPtId = parentPt?.id ?? null;
    if (childPt.parent_project_task_id !== nextParentPtId) {
      await ctx.trx
        .updateTable('ludy_projects.project_task')
        .set({ parent_project_task_id: nextParentPtId })
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', childPt.id)
        .execute();
    }

    ctx.audit({
      projectId: project.id,
      taskId: input.taskId,
      projectTaskId: childPt.id,
      parentTaskId: input.parentTaskId,
      parentProjectTaskId: nextParentPtId,
    });
    await ctx.emit('projects.task.parent.updated', {
      projectId: project.id,
      taskId: input.taskId,
      parentTaskId: input.parentTaskId,
    });

    return {
      projectId: project.id,
      taskId: input.taskId,
      projectTaskId: childPt.id,
      parentTaskId: input.parentTaskId,
      parentProjectTaskId: nextParentPtId,
    };
  },
});

export const projectSubIssueCommands = [projectTaskCreateSubIssue, projectTaskSetParent] as const;
export const projectSubIssueQueries = [projectTaskListSubIssues] as const;
