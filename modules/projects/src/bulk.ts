// SPDX-License-Identifier: AGPL-3.0-only
// Atomic bulk task updates across up to 50 project tasks (#6486, ADR-0065).
// Enforces deterministic lock ordering (lockChartChanges -> position -> project -> tasks ORDER BY t.id ASC),
// active agent lease checks (TASK_CHECKED_OUT), same-project integrity, and <= 10 labels/task caps.
import { sql } from 'kysely';
import { lockChartChanges } from '@ludy/kernel';
import {
  PROJECT_TASK_LABELS_MAX,
  validProjectTaskBulkUpdateInput,
  zProjectTaskBulkUpdateInput,
  type ProjectTaskBulkUpdateResult,
  type ProjectTaskCard,
  type ProjectTaskIssueType,
  type ProjectTaskPriority,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, type CommandContext } from '@ludy/kernel-runtime';
import { loadCycle } from './cycles.ts';
import { applyBulkCustomFieldUpdates } from './custom-fields.ts';
import { validateProjectLabelIds } from './labels.ts';
import { validateProjectMilestone } from './milestones.ts';
import { WRITERS, assertNotArchived, assertTaskNotCheckedOut, loadProject, taskNotFound, userOf, type Trx } from './shared.ts';

type TaskStatus = ProjectTaskCard['status'];

interface LockedBulkTask {
  id: string;
  project_task_id: string;
  status: TaskStatus;
  assignee_position_id: string | null;
  column_id: string | null;
  priority: ProjectTaskPriority;
  issue_type: ProjectTaskIssueType;
  milestone_id: string | null;
  cycle_id: string | null;
  checkout_run_id: string | null;
  lock_expires_at: Date | string | null;
}

async function validatePositionForBulk(ctx: CommandContext, assigneePositionId: string | null): Promise<void> {
  if (assigneePositionId === null) return;
  const position = await ctx.trx
    .selectFrom('ludy_kernel.position')
    .select(['id', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', assigneePositionId)
    .forUpdate()
    .executeTakeFirst();
  if (!position) throw new DomainError('POSITION_NOT_FOUND', 404, 'Không tìm thấy vị trí này');
  if (position.status === 'archived') throw new DomainError('POSITION_ARCHIVED', 409, 'Vị trí này đã ngừng sử dụng');
}

async function validateRemoveLabelIds(
  trx: Trx,
  orgId: string,
  projectId: string,
  removeLabelIds: readonly string[],
): Promise<void> {
  if (removeLabelIds.length === 0) return;
  const found = await trx
    .selectFrom('ludy_projects.project_label')
    .select('id')
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('id', 'in', [...removeLabelIds])
    .execute();
  if (found.length !== removeLabelIds.length) {
    throw new DomainError('LABEL_NOT_FOUND', 404, 'Không tìm thấy nhãn này trong dự án');
  }
}

async function applyBulkLabelChanges(
  ctx: CommandContext,
  projectId: string,
  projectTaskIds: readonly string[],
  addLabelIds: readonly string[],
  removeLabelIds: readonly string[],
): Promise<void> {
  if (addLabelIds.length === 0 && removeLabelIds.length === 0) return;

  const currentRows = await ctx.trx
    .selectFrom('ludy_projects.project_task_label')
    .select(['project_task_id', 'label_id'])
    .where('org_id', '=', ctx.orgId)
    .where('project_id', '=', projectId)
    .where('project_task_id', 'in', [...projectTaskIds])
    .execute();

  const byTask = new Map<string, Set<string>>();
  for (const ptId of projectTaskIds) byTask.set(ptId, new Set());
  for (const row of currentRows) {
    byTask.get(row.project_task_id)?.add(row.label_id);
  }

  const removeSet = new Set(removeLabelIds);
  const inserts: Array<{
    org_id: string;
    project_id: string;
    project_task_id: string;
    label_id: string;
    created_at: Date;
  }> = [];

  for (const ptId of projectTaskIds) {
    const labels = byTask.get(ptId) ?? new Set<string>();
    const afterRemoveCount = [...labels].filter((id) => !removeSet.has(id)).length;
    // addLabelIds and removeLabelIds are already verified disjoint (BULK_LABEL_CONFLICT), preventing double-counting.
    const toAdd = addLabelIds.filter((id) => !labels.has(id));
    if (afterRemoveCount + toAdd.length > PROJECT_TASK_LABELS_MAX) {
      throw new DomainError('PROJECT_TASK_LABELS_MAX', 422, 'Mỗi việc chỉ gắn tối đa 10 nhãn');
    }
    for (const labelId of toAdd) {
      inserts.push({
        org_id: ctx.orgId,
        project_id: projectId,
        project_task_id: ptId,
        label_id: labelId,
        created_at: ctx.now,
      });
    }
  }

  if (removeLabelIds.length > 0) {
    await ctx.trx
      .deleteFrom('ludy_projects.project_task_label')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', projectId)
      .where('project_task_id', 'in', [...projectTaskIds])
      .where('label_id', 'in', [...removeLabelIds])
      .execute();
  }

  if (inserts.length > 0) {
    await ctx.trx
      .insertInto('ludy_projects.project_task_label')
      .values(inserts)
      .onConflict((oc) => oc.columns(['org_id', 'project_task_id', 'label_id']).doNothing())
      .execute();
  }
}

export const projectTaskBulkUpdate = defineCommand({
  name: 'projects.task.bulk_update',
  input: zProjectTaskBulkUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // Intentionally omits `writes`: may invoke kernel.task.set_status and kernel.task.update via ctx.run inside the
  // same transaction, preserving TASK_CHECKED_OUT, OUTSIDE_LEGAL_ENTITY, wakeups, and outbox notifications.
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectTaskBulkUpdateResult> => {
    userOf(ctx.actor);

    const addLabelIds = [...new Set(input.addLabelIds ?? [])];
    const removeLabelIds = [...new Set(input.removeLabelIds ?? [])];
    if (!validProjectTaskBulkUpdateInput({ ...input, addLabelIds, removeLabelIds })) {
      throw new DomainError('BULK_UPDATE_EMPTY', 422, 'Cần chọn ít nhất một thay đổi để cập nhật hàng loạt');
    }
    if (addLabelIds.some((id) => removeLabelIds.includes(id))) {
      throw new DomainError('BULK_LABEL_CONFLICT', 422, 'Không thể vừa thêm vừa gỡ cùng một nhãn');
    }

    const preview = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertNotArchived(preview);

    // Acquire org-chart lock and optional position row lock BEFORE locking project or task rows.
    if (input.assigneePositionId !== undefined) {
      await lockChartChanges(ctx);
      await validatePositionForBulk(ctx, input.assigneePositionId);
    }

    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    let targetColumn: { id: string; task_status: TaskStatus } | null = null;
    if (input.columnId !== undefined) {
      const col = await ctx.trx
        .selectFrom('ludy_projects.project_column')
        .select(['id', 'task_status'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', input.columnId)
        .executeTakeFirst();
      if (!col) throw new DomainError('COLUMN_NOT_FOUND', 404, 'Không tìm thấy cột trên bảng dự án');
      targetColumn = col;
    }

    if (input.milestoneId !== undefined && input.milestoneId !== null) {
      await validateProjectMilestone(ctx.trx, ctx.orgId, project.id, input.milestoneId, true);
    }

    if (input.cycleId !== undefined && input.cycleId !== null) {
      const cycle = await loadCycle(ctx.trx, ctx.orgId, project.id, input.cycleId, false);
      if (cycle.status === 'completed') {
        throw new DomainError('CYCLE_COMPLETED', 409, 'Chu kỳ đã hoàn thành nên không thể chỉnh sửa hoặc gán việc');
      }
    }

    if (addLabelIds.length > 0) {
      await validateProjectLabelIds(ctx.trx, ctx.orgId, project.id, addLabelIds);
    }
    if (removeLabelIds.length > 0) {
      await validateRemoveLabelIds(ctx.trx, ctx.orgId, project.id, removeLabelIds);
    }

    const sortedTaskIds = [...input.taskIds].sort();
    const { rows: lockedTasks } = await sql<LockedBulkTask>`
      SELECT t.id,
             pt.id AS project_task_id,
             t.status,
             t.assignee_position_id,
             pt.column_id,
             pt.priority,
             pt.issue_type,
             pt.milestone_id,
             pt.cycle_id,
             t.checkout_run_id,
             t.lock_expires_at
        FROM ludy_kernel.task t
        JOIN ludy_projects.project_task pt
          ON pt.org_id = t.org_id
         AND pt.task_id = t.id
       WHERE t.org_id = ${ctx.orgId}::uuid
         AND pt.project_id = ${project.id}::uuid
         AND t.id = ANY(${sortedTaskIds}::uuid[])
       ORDER BY t.id ASC
       FOR UPDATE OF t, pt`.execute(ctx.trx);

    if (lockedTasks.length !== sortedTaskIds.length) {
      throw taskNotFound();
    }

    for (const task of lockedTasks) {
      assertTaskNotCheckedOut(task, ctx.now);
    }

    const projectTaskIds = lockedTasks.map((t) => t.project_task_id);
    await applyBulkLabelChanges(ctx, project.id, projectTaskIds, addLabelIds, removeLabelIds);
    const customFieldUpdates = input.customFieldUpdates ?? [];
    const customFieldChanges =
      customFieldUpdates.length > 0
        ? await applyBulkCustomFieldUpdates(ctx, project.id, sortedTaskIds, customFieldUpdates)
        : { changedFieldIds: [] as string[], changedTaskIds: [] as string[], changedPairs: [] };

    for (const task of lockedTasks) {
      if (targetColumn !== null && task.status !== targetColumn.task_status) {
        await ctx.run('kernel.task.set_status', { id: task.id, status: targetColumn.task_status });
      }
      if (input.assigneePositionId !== undefined && task.assignee_position_id !== input.assigneePositionId) {
        await ctx.run('kernel.task.update', { id: task.id, assigneePositionId: input.assigneePositionId });
      }
    }

    const ptPatch: Record<string, unknown> = {};
    if (targetColumn !== null) ptPatch.column_id = targetColumn.id;
    if (input.priority !== undefined) ptPatch.priority = input.priority;
    if (input.issueType !== undefined) ptPatch.issue_type = input.issueType;
    if (input.milestoneId !== undefined) ptPatch.milestone_id = input.milestoneId;
    if (input.cycleId !== undefined) ptPatch.cycle_id = input.cycleId;

    if (Object.keys(ptPatch).length > 0) {
      await ctx.trx
        .updateTable('ludy_projects.project_task')
        .set(ptPatch)
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', 'in', projectTaskIds)
        .execute();
    }

    const changedFields = [
      ...(targetColumn !== null ? ['columnId'] : []),
      ...(input.priority !== undefined ? ['priority'] : []),
      ...(input.issueType !== undefined ? ['issueType'] : []),
      ...(input.milestoneId !== undefined ? ['milestoneId'] : []),
      ...(input.cycleId !== undefined ? ['cycleId'] : []),
      ...(input.assigneePositionId !== undefined ? ['assigneePositionId'] : []),
      ...(addLabelIds.length > 0 ? ['addLabelIds'] : []),
      ...(removeLabelIds.length > 0 ? ['removeLabelIds'] : []),
      ...(customFieldChanges.changedPairs.length > 0 ? ['customFieldUpdates'] : []),
    ];

    ctx.audit({
      projectId: project.id,
      updatedCount: lockedTasks.length,
      taskIds: sortedTaskIds,
      changedFields,
    });
    await ctx.emit('projects.task.bulk_updated', {
      projectId: project.id,
      taskIds: sortedTaskIds,
      changedFields,
      ...(customFieldChanges.changedPairs.length > 0
        ? {
            customFieldIds: customFieldChanges.changedFieldIds,
            customFieldTaskIds: customFieldChanges.changedTaskIds,
            customFieldUpdates: customFieldChanges.changedPairs,
          }
        : {}),
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.task.bulk_updated',
      `Cập nhật hàng loạt ${lockedTasks.length} việc`,
    );

    return {
      projectId: project.id,
      updatedCount: lockedTasks.length,
      taskIds: sortedTaskIds,
    };
  },
});

export const projectBulkCommands = [projectTaskBulkUpdate];
