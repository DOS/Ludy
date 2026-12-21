// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33C Slice 1 (#10400): Ludy Messenger <-> Projects 2-way deep link bridge.
// Strictly cross-module isolated: no direct Messenger table queries or Messenger module imports.
// All Messenger reads run through caller-scoped ctx.query('messenger....') after checking module availability.
import { sql } from 'kysely';
import {
  PROJECT_TASK_TITLE_MAX,
  PROJECTS_MESSENGER_TASK_DESCRIPTION_MAX,
  buildMessengerThreadPath,
  formatProjectTaskKey,
  zProjectMessengerCardPreviewInput,
  zProjectTaskFromMessengerMessageInput,
  type MessengerChannelView,
  type MessengerMessageView,
  type ProjectHealthStatus,
  type ProjectMessengerCardPreviewCard,
  type ProjectMessengerCardPreviewEntry,
  type ProjectMessengerCardPreviewResult,
  type ProjectMessengerProjectCard,
  type ProjectMessengerTaskCard,
  type ProjectStatus,
  type ProjectTaskFromMessengerMessageResult,
  type ProjectTaskIssueType,
  type ProjectTaskPriority,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { loadProjectColumns, resolveTaskColumnId } from './columns.ts';
import { allocateProjectTaskNumber } from './github.ts';
import { syncTaskLabels, validateProjectLabelIds } from './labels.ts';
import { READERS, WRITERS, assertNotArchived, loadProject, userOf } from './shared.ts';

type TaskStatus = ProjectMessengerTaskCard['status'];

async function isMessengerActive(ctx: Pick<CommandContext, 'installed' | 'appEnabled'>): Promise<boolean> {
  if (!ctx.installed('messenger')) return false;
  if (ctx.appEnabled && !(await ctx.appEnabled('messenger'))) return false;
  return true;
}

function buildMessengerTaskTitle(overrideTitle: string | undefined, messageBody: string): string {
  if (overrideTitle !== undefined) {
    const trimmed = overrideTitle.trim();
    if (trimmed.length > 0) return trimmed.slice(0, PROJECT_TASK_TITLE_MAX);
  }
  const firstLine = messageBody
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  const base = firstLine && firstLine.length > 0 ? firstLine : 'Công việc từ Messenger';
  return base.slice(0, PROJECT_TASK_TITLE_MAX);
}

function buildMessengerTaskDescription(
  messageBody: string,
  customDescription: string | undefined,
  threadPath: string,
): string {
  const linkLine = `Nguồn Messenger: ${threadPath}`;
  const rawBase = (customDescription !== undefined ? customDescription : messageBody).trim();
  if (rawBase.length === 0) return linkLine;
  const separator = '\n\n';
  const maxBaseLength = Math.max(0, PROJECTS_MESSENGER_TASK_DESCRIPTION_MAX - separator.length - linkLine.length);
  const clippedBase = rawBase.length > maxBaseLength ? rawBase.slice(0, maxBaseLength).trimEnd() : rawBase;
  return clippedBase.length > 0 ? `${clippedBase}${separator}${linkLine}` : linkLine;
}

function normalizePriority(raw: string | null | undefined): ProjectTaskPriority {
  if (raw === 'urgent' || raw === 'high' || raw === 'medium' || raw === 'low' || raw === 'none') {
    return raw;
  }
  return 'none';
}

function normalizeIssueType(raw: string | null | undefined): ProjectTaskIssueType {
  if (raw === 'task' || raw === 'bug' || raw === 'feature' || raw === 'improvement') {
    return raw;
  }
  return 'task';
}

async function loadDisplayNamesOnly(
  trx: QueryContext['trx'],
  userIds: readonly string[],
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(userIds)];
  const map = new Map<string, string>();
  if (uniqueIds.length === 0) return map;
  // Intentionally select ONLY display_name (never email) so preview cards cannot leak member emails.
  const { rows } = await sql<{ user_id: string; display_name: string | null }>`
    SELECT user_id, display_name
      FROM ludy_kernel.member_profiles(${uniqueIds}::uuid[])`.execute(trx);
  for (const row of rows) {
    const name = row.display_name?.trim();
    if (name) map.set(row.user_id, name);
  }
  return map;
}

// Converts a caller-readable Messenger message into a tainted project task with strict per-(orgId, projectId, messageId)
// idempotency (preventing cross-project existence oracles) and canonical position -> project lock ordering.
// Calls ctx.run('kernel.task.create_from_source', ...), so omits `writes`.
export const projectsTaskFromMessengerMessage = defineCommand({
  name: 'projects.task.from_messenger_message',
  input: zProjectTaskFromMessengerMessageInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectTaskFromMessengerMessageResult> => {
    const userId = userOf(ctx.actor);

    if (!(await isMessengerActive(ctx))) {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Messenger chưa được bật cho tổ chức này');
    }

    // Pre-lock visibility check on the target project before reading Messenger or taking locks.
    const previewProject = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertNotArchived(previewProject);

    // Caller-scoped Messenger channel and message checks under caller RLS.
    const channelRes = await ctx.query<MessengerChannelView>('messenger.channel.get', {
      channelId: input.channelId,
    });
    if (channelRes.status !== 'ok') {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Messenger chưa được bật cho tổ chức này');
    }
    const messageRes = await ctx.query<MessengerMessageView>('messenger.message.get', {
      channelId: input.channelId,
      messageId: input.messageId,
    });
    if (messageRes.status !== 'ok') {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Messenger chưa được bật cho tổ chức này');
    }

    const message = messageRes.value;
    if (message.deletedAt !== null) {
      throw new DomainError('MESSENGER_MESSAGE_DELETED', 409, 'Không thể tạo công việc từ tin nhắn đã xóa');
    }

    // Pre-validate optional columnId and labelIds before locking or inserting a kernel task.
    let effectiveStatus: TaskStatus = 'todo';
    if (input.columnId !== undefined) {
      const previewColumns = await loadProjectColumns(ctx.trx, ctx.orgId, previewProject.id, false);
      const requestedColumn = previewColumns.find((c) => c.id === input.columnId);
      if (!requestedColumn) {
        throw new DomainError('COLUMN_NOT_FOUND', 404, 'Không tìm thấy cột trên bảng dự án');
      }
      effectiveStatus = requestedColumn.taskStatus;
    }
    if (input.labelIds !== undefined && input.labelIds.length > 0) {
      await validateProjectLabelIds(ctx.trx, ctx.orgId, previewProject.id, input.labelIds);
    }

    const threadPath = buildMessengerThreadPath(message.channelId, message.id);

    // Transaction advisory lock scoped strictly to (orgId, projectId, messageId), never org-wide (orgId, messageId),
    // so converting the same message in a private project never collides with or leaks existence to outsiders.
    const lockKey = `projects.messenger_task:${ctx.orgId.toLowerCase()}:${previewProject.id.toLowerCase()}:${message.id.toLowerCase()}`;
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${lockKey}, 0))`.execute(ctx.trx);

    const existingRes = await sql<{
      project_task_id: string;
      task_id: string;
      task_number: number | null;
      github_enabled: boolean | null;
      task_key_prefix: string | null;
    }>`
      SELECT pt.id AS project_task_id,
             pt.task_id,
             pt.task_number,
             b.github_enabled,
             b.task_key_prefix
        FROM ludy_projects.project_task pt
        JOIN ludy_kernel.task t
          ON t.org_id = pt.org_id AND t.id = pt.task_id
        LEFT JOIN ludy_projects.github_project_binding b
          ON b.org_id = pt.org_id AND b.project_id = pt.project_id
       WHERE pt.org_id = ${ctx.orgId}::uuid
         AND pt.project_id = ${previewProject.id}::uuid
         AND t.source_ref->>'type' = 'messenger.message'
         AND t.source_ref->>'id' = ${message.id}
       ORDER BY pt.created_at ASC, pt.id ASC
       LIMIT 1`.execute(ctx.trx);

    const existing = existingRes.rows[0];
    if (existing) {
      const existingTaskKey = existing.github_enabled
        ? formatProjectTaskKey(existing.task_key_prefix, existing.task_number)
        : null;
      ctx.audit({
        projectId: previewProject.id,
        channelId: message.channelId,
        messageId: message.id,
        taskId: existing.task_id,
        projectTaskId: existing.project_task_id,
        alreadyExisted: true,
      });
      return {
        projectId: previewProject.id,
        taskId: existing.task_id,
        projectTaskId: existing.project_task_id,
        taskKey: existingTaskKey,
        channelId: message.channelId,
        messageId: message.id,
        threadPath,
        alreadyExisted: true,
      };
    }

    const taskTitle = buildMessengerTaskTitle(input.title, message.body);
    const taskDescription = buildMessengerTaskDescription(message.body, input.description, threadPath);
    const priority: ProjectTaskPriority = input.priority ?? 'none';
    const issueType: ProjectTaskIssueType = input.issueType ?? 'task';
    const assigneePositionId = input.assigneePositionId ?? null;

    // Canonical lock order: kernel.task.create_from_source locks ludy_kernel.position FIRST,
    // then loadProject(..., true) locks ludy_projects.project.
    const { taskId } = await ctx.run<{ taskId: string }>('kernel.task.create_from_source', {
      sourceType: 'messenger.message',
      sourceId: message.id,
      channelId: message.channelId,
      title: taskTitle,
      description: taskDescription,
      titleFromSource: input.title === undefined,
      positionId: assigneePositionId,
      due: input.due ?? null,
    });

    if (effectiveStatus !== 'todo') {
      await ctx.run('kernel.task.set_status', { id: taskId, status: effectiveStatus });
    }

    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    const columns = await loadProjectColumns(ctx.trx, ctx.orgId, project.id, false);
    let columnId: string | null = null;
    if (input.columnId !== undefined) {
      const matched = columns.find((c) => c.id === input.columnId);
      if (!matched) {
        throw new DomainError('COLUMN_NOT_FOUND', 404, 'Không tìm thấy cột trên bảng dự án');
      }
      if (matched.taskStatus !== effectiveStatus) {
        throw new DomainError('COLUMN_STATUS_MISMATCH', 400, 'Trạng thái không khớp với cột đã chọn');
      }
      columnId = matched.id;
    } else if (columns.length > 0) {
      columnId = resolveTaskColumnId(columns, null, effectiveStatus);
    }

    const taskNumber = await allocateProjectTaskNumber(ctx.trx, ctx.orgId, project.id, ctx.now);
    const validLabelIds =
      input.labelIds !== undefined && input.labelIds.length > 0
        ? await validateProjectLabelIds(ctx.trx, ctx.orgId, project.id, input.labelIds)
        : [];

    const insertedPt = await ctx.trx
      .insertInto('ludy_projects.project_task')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        task_id: taskId,
        task_number: taskNumber,
        column_id: columnId,
        priority,
        issue_type: issueType,
        added_by: userId,
        created_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    if (validLabelIds.length > 0) {
      await syncTaskLabels(ctx.trx, ctx.orgId, project.id, insertedPt.id, ctx.now, validLabelIds);
    }

    let taskKey: string | null = null;
    if (taskNumber !== null) {
      const binding = await ctx.trx
        .selectFrom('ludy_projects.github_project_binding')
        .select('task_key_prefix')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('github_enabled', '=', true)
        .executeTakeFirst();
      taskKey = formatProjectTaskKey(binding?.task_key_prefix, taskNumber);
    }

    // PII-free audit metadata: IDs and enums only, zero cleartext message body or task title.
    ctx.audit({
      projectId: project.id,
      channelId: message.channelId,
      messageId: message.id,
      taskId,
      projectTaskId: insertedPt.id,
      assigneePositionId,
      priority,
      issueType,
      ...(columnId !== null ? { columnId } : {}),
      ...(validLabelIds.length > 0 ? { labelCount: validLabelIds.length } : {}),
      alreadyExisted: false,
    });
    await ctx.emit('projects.task.created', { projectId: project.id, taskId });
    await ctx.activity('projects.project', project.id, 'projects.task.created', 'Tạo việc từ Messenger');

    return {
      projectId: project.id,
      taskId,
      projectTaskId: insertedPt.id,
      taskKey,
      channelId: message.channelId,
      messageId: message.id,
      threadPath,
      alreadyExisted: false,
    };
  },
});

// Batched, RLS-safe live card preview for Messenger embeds (1..20 mixed project/task IDs, <= 3 SQL queries).
// Runs strictly inside caller ctx.trx so project_visibility RLS, le_scope RLS, and NOT is_template apply uniformly.
export const projectsMessengerCardPreview = defineQuery({
  name: 'projects.messenger.card_preview',
  input: zProjectMessengerCardPreviewInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectMessengerCardPreviewResult> => {
    userOf(ctx.actor);

    const projectIds = [...new Set(input.items.filter((i) => i.kind === 'project').map((i) => i.id.toLowerCase()))];
    const taskIds = [...new Set(input.items.filter((i) => i.kind === 'task').map((i) => i.id.toLowerCase()))];

    interface ProjectPreviewRow {
      id: string;
      name: string;
      status: string;
      health_status: string | null;
      target_on: string | null;
      owner_user_id: string | null;
      open_n: number;
      done_n: number;
      total_n: number;
    }

    interface TaskPreviewRow {
      task_id: string;
      project_id: string;
      project_name: string;
      task_number: number | null;
      github_enabled: boolean | null;
      task_key_prefix: string | null;
      title: string;
      status: string;
      priority: string | null;
      issue_type: string | null;
      due: Date | string | null;
      holder_user_id: string | null;
      agent_display_name: string | null;
    }

    // Query 1 (projects + live progress counts) and Query 2 (tasks + project + assignee position/agent).
    const [projectRows, taskRows] = await Promise.all([
      projectIds.length > 0
        ? sql<ProjectPreviewRow>`
            SELECT p.id,
                   p.name,
                   p.status,
                   p.health_status,
                   p.target_on,
                   p.owner_user_id,
                   COALESCE(c.open_n, 0)::int AS open_n,
                   COALESCE(c.done_n, 0)::int AS done_n,
                   COALESCE(c.total_n, 0)::int AS total_n
              FROM ludy_projects.project p
              LEFT JOIN (
                SELECT pt.project_id,
                       pg_catalog.count(t.id) FILTER (WHERE t.status IN ('todo', 'in_progress', 'waiting', 'in_review'))::int AS open_n,
                       pg_catalog.count(t.id) FILTER (WHERE t.status = 'done')::int AS done_n,
                       pg_catalog.count(t.id) FILTER (WHERE t.status <> 'cancelled')::int AS total_n
                  FROM ludy_projects.project_task pt
                  JOIN ludy_kernel.task t
                    ON t.org_id = pt.org_id AND t.id = pt.task_id
                 WHERE pt.org_id = ${ctx.orgId}::uuid
                   AND pt.project_id = ANY(${projectIds}::uuid[])
                 GROUP BY pt.project_id
              ) c ON c.project_id = p.id
             WHERE p.org_id = ${ctx.orgId}::uuid
               AND NOT p.is_template
               AND p.id = ANY(${projectIds}::uuid[])`.execute(ctx.trx).then((r) => r.rows)
        : Promise.resolve<ProjectPreviewRow[]>([]),
      taskIds.length > 0
        ? sql<TaskPreviewRow>`
            SELECT t.id AS task_id,
                   p.id AS project_id,
                   p.name AS project_name,
                   pt.task_number,
                   b.github_enabled,
                   b.task_key_prefix,
                   t.title,
                   t.status,
                   pt.priority,
                   pt.issue_type,
                   t.due,
                   pos.holder_user_id,
                   ag.display_name AS agent_display_name
              FROM ludy_projects.project_task pt
              JOIN ludy_projects.project p
                ON p.org_id = pt.org_id AND p.id = pt.project_id
              JOIN ludy_kernel.task t
                ON t.org_id = pt.org_id AND t.id = pt.task_id
              LEFT JOIN ludy_projects.github_project_binding b
                ON b.org_id = p.org_id AND b.project_id = p.id
              LEFT JOIN ludy_kernel.position pos
                ON pos.org_id = t.org_id AND pos.id = t.assignee_position_id
              LEFT JOIN ludy_kernel.agent ag
                ON ag.org_id = pos.org_id AND ag.id = pos.holder_agent_id
             WHERE pt.org_id = ${ctx.orgId}::uuid
               AND NOT p.is_template
               AND pt.task_id = ANY(${taskIds}::uuid[])`.execute(ctx.trx).then((r) => r.rows)
        : Promise.resolve<TaskPreviewRow[]>([]),
    ]);

    // Query 3: single batched display_name lookup for all visible project owners and task assignees (zero email).
    const profileIds: string[] = [];
    for (const p of projectRows) {
      if (p.owner_user_id !== null) profileIds.push(p.owner_user_id);
    }
    for (const t of taskRows) {
      if (t.holder_user_id !== null) profileIds.push(t.holder_user_id);
    }
    const displayNames = await loadDisplayNamesOnly(ctx.trx, profileIds);

    const projectCards = new Map<string, ProjectMessengerProjectCard>();
    for (const row of projectRows) {
      projectCards.set(row.id, {
        kind: 'project',
        id: row.id,
        name: row.name,
        status: row.status as ProjectStatus,
        healthStatus: row.health_status as ProjectHealthStatus | null,
        targetOn: row.target_on,
        ownerDisplayName: row.owner_user_id !== null ? (displayNames.get(row.owner_user_id) ?? null) : null,
        openTaskCount: row.open_n,
        doneTaskCount: row.done_n,
        totalTaskCount: row.total_n,
        href: `/projects/${row.id}`,
      });
    }

    const taskCards = new Map<string, ProjectMessengerTaskCard>();
    for (const row of taskRows) {
      const assigneeDisplayName =
        row.holder_user_id !== null
          ? (displayNames.get(row.holder_user_id) ?? null)
          : row.agent_display_name !== null && row.agent_display_name.trim().length > 0
            ? row.agent_display_name.trim()
            : null;
      taskCards.set(row.task_id, {
        kind: 'task',
        id: row.task_id,
        projectId: row.project_id,
        projectName: row.project_name,
        taskKey: row.github_enabled ? formatProjectTaskKey(row.task_key_prefix, row.task_number) : null,
        title: row.title,
        status: row.status as TaskStatus,
        priority: normalizePriority(row.priority),
        issueType: normalizeIssueType(row.issue_type),
        due: row.due === null ? null : new Date(row.due).toISOString(),
        assigneeDisplayName,
        href: `/projects/${row.project_id}?task=${row.task_id}`,
      });
    }

    const items: ProjectMessengerCardPreviewEntry[] = input.items.map((req) => {
      const key = req.id.toLowerCase();
      const card: ProjectMessengerCardPreviewCard | null =
        req.kind === 'project' ? (projectCards.get(key) ?? null) : (taskCards.get(key) ?? null);
      return {
        kind: req.kind,
        id: req.id,
        card,
      };
    });

    return { items };
  },
});

export const projectMessengerBridgeCommands = [projectsTaskFromMessengerMessage];
export const projectMessengerBridgeQueries = [projectsMessengerCardPreview];
