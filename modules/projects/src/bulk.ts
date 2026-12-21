// SPDX-License-Identifier: AGPL-3.0-only
// Atomic bulk task updates across up to 50 project tasks (#6486, ADR-0065).
// Enforces deterministic lock ordering (lockChartChanges -> position -> project -> tasks ORDER BY t.id ASC),
// active agent lease checks (TASK_CHECKED_OUT), same-project integrity, and <= 10 labels/task caps.
import { sql } from 'kysely';
import { lockChartChanges } from '@ludy/kernel';
import {
  PROJECT_COLUMNS_MAX,
  PROJECT_LABELS_MAX,
  PROJECT_TASK_LABELS_MAX,
  PROJECT_TASK_TITLE_MAX,
  validProjectTaskBulkUpdateInput,
  zProjectBulkTriageSuggestInput,
  zProjectTaskBulkUpdateInput,
  type ProjectLabelColorToken,
  type ProjectTaskBulkUpdateResult,
  type ProjectTaskCard,
  type ProjectTaskIssueType,
  type ProjectTaskPriority,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';
import { loadCycle } from './cycles.ts';
import { applyBulkCustomFieldUpdates } from './custom-fields.ts';
import { validateProjectLabelIds } from './labels.ts';
import { validateProjectMilestone } from './milestones.ts';
import { loadProjectsAiMeta } from './roadmap.ts';
import {
  WRITERS,
  assertNotArchived,
  assertTaskNotCheckedOut,
  loadProject,
  memberProfilesMap,
  taskNotFound,
  userOf,
  type Trx,
} from './shared.ts';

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

const BULK_TRIAGE_DESCRIPTION_MAX = 600;
const BULK_TRIAGE_SEATS_MAX = 60;
const BULK_TRIAGE_MILESTONES_MAX = 50;
const BULK_TRIAGE_CYCLES_MAX = 30;

function trimSourceText(value: string, max: number): string {
  const cleaned = value.trim();
  return cleaned.length <= max ? cleaned : cleaned.slice(0, max);
}

interface BulkTriageSourceTaskRow {
  id: string;
  project_task_id: string;
  title: string;
  description: string | null;
  status: TaskStatus;
  tainted: boolean;
  legal_entity_id: string | null;
  assignee_position_id: string | null;
  column_id: string | null;
  priority: ProjectTaskPriority;
  issue_type: ProjectTaskIssueType;
  milestone_id: string | null;
  cycle_id: string | null;
  checked_out: boolean;
}

interface BulkTriageCandidatePositionRow {
  id: string;
  title: string;
  holder_user_id: string | null;
  holder_agent_id: string | null;
}

export interface ProjectTaskBulkTriageSourceTask {
  taskId: string;
  title: string;
  description: string | null;
  status: TaskStatus;
  columnId: string | null;
  priority: ProjectTaskPriority;
  issueType: ProjectTaskIssueType;
  assigneePositionId: string | null;
  milestoneId: string | null;
  cycleId: string | null;
  tainted: boolean;
  checkedOut: boolean;
  existingLabelIds: string[];
  existingLabelCount: number;
}

export interface ProjectTaskBulkTriageSource {
  projectId: string;
  projectName: string;
  cyclesEnabled: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  checkedOutCount: number;
  tasks: ProjectTaskBulkTriageSourceTask[];
  columns: Array<{ id: string; name: string; taskStatus: TaskStatus }>;
  seats: Array<{ id: string; title: string; holderName: string | null; isAgent: boolean; onProject: boolean }>;
  milestones: Array<{ id: string; name: string; status: string; targetOn: string | null }>;
  cycles: Array<{ id: string; number: number; name: string; status: string }>;
  labels: Array<{ id: string; name: string; colorToken: ProjectLabelColorToken }>;
}

/**
 * Read-only context loader for Wave 32D Slice 3 (#10296): Metered @Vy Bulk Triage Helper.
 * Enforces WRITERS access, non-archived project guard, caller RLS (project_visibility + le_scope),
 * strict exact-count task batch verification (404 TASK_NOT_FOUND on any missing/foreign/out-of-scope ID),
 * legal-entity seat filtering via the ludy_app-safe holder/le_scope predicate (matching userHolderCovers),
 * and strict PII minimization (never exposes user emails, private notes, time rates, expenses, margin, or attachment bytes).
 */
export const projectTaskBulkTriageSource = defineQuery({
  name: 'projects.task.bulk_triage_source',
  input: zProjectBulkTriageSuggestInput,
  access: WRITERS,
  handler: async (ctx, input): Promise<ProjectTaskBulkTriageSource> => {
    userOf(ctx.actor);
    if (!ctx.role || !WRITERS.includes(ctx.role)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên viết mới dùng được gợi ý phân loại hàng loạt');
    }

    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertNotArchived(project);

    const sortedTaskIds = [...input.taskIds].sort();
    const { rows: taskRows } = await sql<BulkTriageSourceTaskRow>`
      SELECT t.id,
             pt.id AS project_task_id,
             t.title,
             t.description,
             t.status,
             t.tainted,
             t.legal_entity_id,
             t.assignee_position_id,
             pt.column_id,
             pt.priority,
             pt.issue_type,
             pt.milestone_id,
             pt.cycle_id,
             (
               t.checkout_run_id IS NOT NULL
               AND t.lock_expires_at IS NOT NULL
               AND t.lock_expires_at > pg_catalog.now()
             ) AS checked_out
        FROM ludy_kernel.task t
        JOIN ludy_projects.project_task pt
          ON pt.org_id = t.org_id
         AND pt.task_id = t.id
       WHERE t.org_id = ${ctx.orgId}::uuid
         AND pt.project_id = ${project.id}::uuid
         AND t.id = ANY(${sortedTaskIds}::uuid[])
       ORDER BY t.id ASC`.execute(ctx.trx);

    if (taskRows.length !== sortedTaskIds.length) {
      throw taskNotFound();
    }

    const projectTaskIds = taskRows.map((row) => row.project_task_id);
    const labelLinkRows = await ctx.trx
      .selectFrom('ludy_projects.project_task_label')
      .select(['project_task_id', 'label_id'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('project_task_id', 'in', projectTaskIds)
      .execute();

    const labelsByProjectTaskId = new Map<string, string[]>();
    for (const ptId of projectTaskIds) labelsByProjectTaskId.set(ptId, []);
    for (const link of labelLinkRows) {
      labelsByProjectTaskId.get(link.project_task_id)?.push(link.label_id);
    }

    const columnRows = await ctx.trx
      .selectFrom('ludy_projects.project_column')
      .select(['id', 'name', 'task_status'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .orderBy('sort_key', 'asc')
      .orderBy('id', 'asc')
      .limit(PROJECT_COLUMNS_MAX)
      .execute();

    const milestoneRows = await ctx.trx
      .selectFrom('ludy_projects.project_milestone')
      .select(['id', 'name', 'status', 'target_on'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('status', '<>', 'archived')
      .orderBy('sort_key', 'asc')
      .orderBy('id', 'asc')
      .limit(BULK_TRIAGE_MILESTONES_MAX)
      .execute();

    const cycleRows = project.cycles_enabled
      ? await ctx.trx
          .selectFrom('ludy_projects.project_cycle')
          .select(['id', 'number', 'name', 'status'])
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('status', 'in', ['active', 'upcoming'])
          .orderBy('number', 'asc')
          .orderBy('id', 'asc')
          .limit(BULK_TRIAGE_CYCLES_MAX)
          .execute()
      : [];

    const labelRows = await ctx.trx
      .selectFrom('ludy_projects.project_label')
      .select(['id', 'name', 'color_token'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .orderBy('name', 'asc')
      .orderBy('id', 'asc')
      .limit(PROJECT_LABELS_MAX)
      .execute();

    const distinctLegalEntityIds = [
      ...new Set(taskRows.map((row) => row.legal_entity_id).filter((id): id is string => id !== null)),
    ];

    const positionRows: BulkTriageCandidatePositionRow[] =
      distinctLegalEntityIds.length > 0
        ? (
            await sql<BulkTriageCandidatePositionRow>`
              SELECT p.id, p.title, p.holder_user_id, p.holder_agent_id
                FROM ludy_kernel.position p
               WHERE p.org_id = ${ctx.orgId}::uuid
                 AND p.status <> 'archived'
                 AND NOT EXISTS (
                   SELECT 1
                     FROM pg_catalog.unnest(${distinctLegalEntityIds}::uuid[]) AS le(id)
                    WHERE NOT (
                      CASE
                        WHEN p.holder_user_id IS NULL THEN
                          '*' = ANY (p.le_scope) OR le.id::text = ANY (p.le_scope)
                        ELSE
                          COALESCE((
                            SELECT m.role IN ('owner', 'admin')
                                OR EXISTS (
                                     SELECT 1
                                       FROM ludy_kernel.role_assignment a
                                      WHERE a.org_id = m.org_id
                                        AND a.user_id = m.user_id
                                        AND (a.legal_entity_id IS NULL OR a.legal_entity_id = le.id)
                                   )
                                OR ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
                                    AND NOT EXISTS (
                                      SELECT 1
                                        FROM ludy_kernel.role_assignment a
                                       WHERE a.org_id = m.org_id
                                         AND a.user_id = m.user_id
                                    ))
                              FROM ludy_kernel.tenant_member m
                             WHERE m.org_id = ${ctx.orgId}::uuid
                               AND m.user_id = p.holder_user_id
                          ), false)
                      END
                    )
                 )
               ORDER BY p.title ASC, p.id ASC
               LIMIT ${BULK_TRIAGE_SEATS_MAX}`.execute(ctx.trx)
          ).rows
        : await ctx.trx
            .selectFrom('ludy_kernel.position')
            .select(['id', 'title', 'holder_user_id', 'holder_agent_id'])
            .where('org_id', '=', ctx.orgId)
            .where('status', '<>', 'archived')
            .orderBy('title', 'asc')
            .orderBy('id', 'asc')
            .limit(BULK_TRIAGE_SEATS_MAX)
            .execute();

    const holderUserIds = positionRows
      .map((p) => p.holder_user_id)
      .filter((id): id is string => id !== null);
    const projectMemberIds = new Set<string>();
    if (holderUserIds.length > 0) {
      const projectMemberRows = await ctx.trx
        .selectFrom('ludy_projects.project_member')
        .select('user_id')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('user_id', 'in', holderUserIds)
        .execute();
      for (const m of projectMemberRows) {
        projectMemberIds.add(m.user_id);
      }
    }
    const profiles = await memberProfilesMap(ctx.trx, holderUserIds);

    const holderAgentIds = positionRows
      .map((p) => p.holder_agent_id)
      .filter((id): id is string => id !== null);
    const agentNames = new Map<string, string>();
    if (holderAgentIds.length > 0) {
      const agents = await ctx.trx
        .selectFrom('ludy_kernel.agent')
        .select(['id', 'display_name'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', holderAgentIds)
        .execute();
      for (const agent of agents) {
        agentNames.set(agent.id, agent.display_name);
      }
    }

    const aiMeta = await loadProjectsAiMeta(ctx.trx, ctx.orgId);

    const tasks: ProjectTaskBulkTriageSourceTask[] = taskRows.map((row) => {
      const existingLabelIds = labelsByProjectTaskId.get(row.project_task_id) ?? [];
      return {
        taskId: row.id,
        title: trimSourceText(row.title, PROJECT_TASK_TITLE_MAX),
        description: row.description ? trimSourceText(row.description, BULK_TRIAGE_DESCRIPTION_MAX) : null,
        status: row.status,
        columnId: row.column_id,
        priority: row.priority,
        issueType: row.issue_type,
        assigneePositionId: row.assignee_position_id,
        milestoneId: row.milestone_id,
        cycleId: row.cycle_id,
        tainted: row.tainted,
        checkedOut: row.checked_out === true,
        existingLabelIds,
        existingLabelCount: existingLabelIds.length,
      };
    });

    const checkedOutCount = tasks.filter((t) => t.checkedOut).length;

    return {
      projectId: project.id,
      projectName: project.name,
      cyclesEnabled: project.cycles_enabled,
      aiStopped: aiMeta.aiStopped,
      aiBudgetSpent: aiMeta.aiBudgetSpent,
      checkedOutCount,
      tasks,
      columns: columnRows.map((c) => ({
        id: c.id,
        name: c.name,
        taskStatus: c.task_status as TaskStatus,
      })),
      seats: positionRows.map((p) => {
        // Strictly omit user emails for PII minimization (displayName or agent display_name only).
        const holderName =
          p.holder_user_id !== null
            ? (profiles.get(p.holder_user_id)?.displayName ?? null)
            : p.holder_agent_id !== null
              ? (agentNames.get(p.holder_agent_id) ?? null)
              : null;
        return {
          id: p.id,
          title: p.title,
          holderName,
          isAgent: p.holder_agent_id !== null,
          onProject: p.holder_user_id !== null && projectMemberIds.has(p.holder_user_id),
        };
      }),
      milestones: milestoneRows.map((m) => ({
        id: m.id,
        name: m.name,
        status: m.status,
        targetOn: m.target_on ? String(m.target_on).slice(0, 10) : null,
      })),
      cycles: cycleRows.map((cy) => ({
        id: cy.id,
        number: cy.number,
        name: cy.name,
        status: cy.status,
      })),
      labels: labelRows.map((l) => ({
        id: l.id,
        name: l.name,
        colorToken: l.color_token as ProjectLabelColorToken,
      })),
    };
  },
});

export const projectBulkCommands = [projectTaskBulkUpdate];
export const projectBulkQueries = [projectTaskBulkTriageSource];
