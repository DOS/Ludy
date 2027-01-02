// SPDX-License-Identifier: AGPL-3.0-only
// Isolated per-task attachments on ludy_projects.task_attachment (#6340, parent #6290, ADR-0064).
// Storage key is projects/<org_id>/<attachment_id> (never ludy_kernel.file). UPDATE is revoked on
// task_attachment in SQL, so all mutations lock ludy_kernel.task -> ludy_projects.project_task FOR UPDATE.
import { z } from 'zod';
import {
  PROJECT_TASK_ATTACHMENTS_MAX,
  PROJECT_TASK_ATTACHMENT_FILENAME_MAX,
  PROJECT_TASK_ATTACHMENT_MAX_BYTES,
  auditValue,
  tableWrite,
  zId,
  zProjectAttachmentSetPortalCuratedInput,
  zProjectTaskAttachmentDeleteInput,
  zProjectTaskAttachmentListInput,
  type ProjectAttachmentSetPortalCuratedResult,
  type ProjectTaskAttachment,
  type ProjectTaskAttachmentDeleteResult,
  type ProjectTaskAttachmentListResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { projectsManifest } from './manifest.ts';
import { READERS, WRITERS, assertNotArchived, assertTaskNotCheckedOut, loadProject, taskNotFound, userOf } from './shared.ts';

const TABLES = projectsManifest.tables;
const TASK_ATTACHMENT = TABLES.ludy_projects.task_attachment;

const projectTarget = (input: { projectId: string }) => ({ type: 'projects.project', id: input.projectId });
const attachmentNotFound = () =>
  new DomainError('PROJECT_ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');

export interface ProjectTaskAttachmentDownloadMeta {
  attachmentId: string;
  projectId: string;
  projectTaskId: string;
  taskId: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  storageKey: string;
}

interface AttachmentRow {
  id: string;
  project_id: string;
  project_task_id: string;
  task_id: string;
  uploaded_by: string | null;
  filename: string;
  content_type: string;
  size_bytes: number;
  sha256: string;
  portal_curated: boolean;
  comment_id: string | null;
  created_at: Date | string;
}

function toAttachmentView(row: AttachmentRow): ProjectTaskAttachment {
  return {
    id: row.id,
    projectId: row.project_id,
    projectTaskId: row.project_task_id,
    taskId: row.task_id,
    uploadedBy: row.uploaded_by,
    filename: row.filename,
    contentType: row.content_type,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    portalCurated: row.portal_curated,
    commentId: row.comment_id,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

const zProjectTaskAttachmentCreateInput = z.strictObject({
  attachmentId: zId,
  projectId: zId,
  projectTaskId: zId,
  commentId: zId.nullable().optional(),
  filename: z.string().trim().min(1).max(PROJECT_TASK_ATTACHMENT_FILENAME_MAX),
  contentType: z.string().trim().min(1).max(128),
  sizeBytes: z.number().int().min(1).max(PROJECT_TASK_ATTACHMENT_MAX_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  storageKey: z.string().regex(/^projects\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/),
  storageReservationId: zId.optional(),
});

export const projectTaskAttachmentCreate = defineCommand({
  name: 'projects.task.attachment.create',
  input: zProjectTaskAttachmentCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'task_attachment', [
      'org_id',
      'id',
      'project_id',
      'project_task_id',
      'task_id',
      'uploaded_by',
      'filename',
      'content_type',
      'size_bytes',
      'sha256',
      'storage_key',
      'comment_id',
      'created_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<{ attachment: ProjectTaskAttachment }> => {
    const userId = userOf(ctx.actor);
    const expectedKey = `projects/${ctx.orgId}/${input.attachmentId}`;
    if (input.storageKey !== expectedKey) {
      throw new DomainError('INVALID', 400, 'Khóa lưu trữ tệp đính kèm không hợp lệ');
    }

    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    const previewPt = await ctx.trx
      .selectFrom('ludy_projects.project_task')
      .select(['id', 'task_id'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.projectTaskId)
      .executeTakeFirst();
    if (!previewPt) throw taskNotFound();

    // Canonical lock order: ludy_kernel.task -> ludy_projects.project_task (never FOR UPDATE on task_attachment).
    const task = await ctx.trx
      .selectFrom('ludy_kernel.task')
      .select(['id', 'checkout_run_id', 'lock_expires_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', previewPt.task_id)
      .forUpdate()
      .executeTakeFirst();
    if (!task) throw taskNotFound();

    const pt = await ctx.trx
      .selectFrom('ludy_projects.project_task')
      .select(['id', 'task_id'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.projectTaskId)
      .where('task_id', '=', task.id)
      .forUpdate()
      .executeTakeFirst();
    if (!pt) throw taskNotFound();
    assertTaskNotCheckedOut(task, ctx.now);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.task_attachment')
      .select(({ fn }) => fn.countAll<string>().as('n'))
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('project_task_id', '=', pt.id)
      .executeTakeFirst();
    if (Number(existing?.n ?? 0) >= PROJECT_TASK_ATTACHMENTS_MAX) {
      throw new DomainError('PROJECT_TASK_ATTACHMENTS_MAX', 422, 'Mỗi công việc chỉ đính kèm tối đa 20 tệp');
    }

    const commentId = input.commentId ?? null;
    if (commentId !== null) {
      const comment = await ctx.trx
        .selectFrom('ludy_kernel.task_comment')
        .select(['id', 'task_id', 'author_type', 'author_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', commentId)
        .where('task_id', '=', pt.task_id)
        .executeTakeFirst();
      if (!comment) {
        throw new DomainError('TASK_COMMENT_NOT_FOUND', 404, 'Không tìm thấy bình luận trên công việc này');
      }
      const isAuthor = comment.author_type === 'user' && comment.author_id === userId;
      const isOrgAdmin = ctx.role === 'owner' || ctx.role === 'admin';
      if (!isAuthor && !isOrgAdmin) {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ tác giả bình luận hoặc quản trị viên mới đính kèm tệp vào bình luận này');
      }
    }

    const row = await ctx.trx
      .insertInto('ludy_projects.task_attachment')
      .values({
        org_id: ctx.orgId,
        id: input.attachmentId,
        project_id: project.id,
        project_task_id: pt.id,
        task_id: pt.task_id,
        uploaded_by: userId,
        comment_id: commentId,
        filename: input.filename,
        content_type: input.contentType,
        size_bytes: input.sizeBytes,
        sha256: input.sha256,
        storage_key: expectedKey,
        created_at: ctx.now,
      })
      .returning([
        'id',
        'project_id',
        'project_task_id',
        'task_id',
        'uploaded_by',
        'filename',
        'content_type',
        'size_bytes',
        'sha256',
        'portal_curated',
        'comment_id',
        'created_at',
      ])
      .executeTakeFirstOrThrow();

    if (input.storageReservationId !== undefined) {
      await ctx.run('kernel.file.upload.release_reservation', {
        reservationId: input.storageReservationId.toLowerCase(),
        sizeBytes: Number(row.size_bytes),
      });
    }

    ctx.audit({
      projectId: project.id,
      projectTaskId: pt.id,
      taskId: pt.task_id,
      attachmentId: row.id,
      filename: auditValue(TASK_ATTACHMENT, 'filename', row.filename),
      contentType: row.content_type,
      sizeBytes: row.size_bytes,
    });
    await ctx.emit('projects.task.attachment.created', {
      projectId: project.id,
      taskId: pt.task_id,
      attachmentId: row.id,
    });
    return { attachment: toAttachmentView(row) };
  },
});

export const projectTaskAttachmentList = defineQuery({
  name: 'projects.task.attachment.list',
  input: zProjectTaskAttachmentListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectTaskAttachmentListResult> => {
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
      .select(['id', 'task_id'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('task_id', '=', input.taskId)
      .executeTakeFirst();
    if (!pt) throw taskNotFound();

    const rows = await ctx.trx
      .selectFrom('ludy_projects.task_attachment')
      .select([
        'id',
        'project_id',
        'project_task_id',
        'task_id',
        'uploaded_by',
        'filename',
        'content_type',
        'size_bytes',
        'sha256',
        'portal_curated',
        'comment_id',
        'created_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('project_task_id', '=', pt.id)
      .where('task_id', '=', pt.task_id)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute();

    return {
      projectId: project.id,
      projectTaskId: pt.id,
      taskId: pt.task_id,
      attachments: rows.map(toAttachmentView),
    };
  },
});

export const projectTaskAttachmentDownloadMeta = defineQuery({
  name: 'projects.task.attachment.download_meta',
  input: z.strictObject({ attachmentId: zId }),
  access: READERS,
  handler: async (ctx, input): Promise<ProjectTaskAttachmentDownloadMeta> => {
    userOf(ctx.actor);
    const row = await ctx.trx
      .selectFrom('ludy_projects.task_attachment')
      .select([
        'id',
        'project_id',
        'project_task_id',
        'task_id',
        'filename',
        'content_type',
        'size_bytes',
        'sha256',
        'storage_key',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.attachmentId)
      .executeTakeFirst();
    if (!row) throw attachmentNotFound();

    return {
      attachmentId: row.id,
      projectId: row.project_id,
      projectTaskId: row.project_task_id,
      taskId: row.task_id,
      filename: row.filename,
      contentType: row.content_type,
      sizeBytes: row.size_bytes,
      sha256: row.sha256,
      storageKey: row.storage_key,
    };
  },
});

export const projectTaskAttachmentDelete = defineCommand({
  name: 'projects.task.attachment.delete',
  input: zProjectTaskAttachmentDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'task_attachment', ['org_id', 'project_id', 'id']),
    // AFTER DELETE trigger task_attachment_enqueue_cleanup enqueues the doomed storage_key for async worker cleanup.
    tableWrite(TABLES, 'ludy_projects', 'task_attachment_blob_cleanup', ['org_id', 'storage_key', 'queued_at', 'not_before']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectTaskAttachmentDeleteResult> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.task_attachment')
      .select(['id', 'project_task_id', 'task_id', 'filename'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.attachmentId)
      .executeTakeFirst();

    if (!existing) {
      ctx.audit({ projectId: project.id, attachmentId: input.attachmentId, deleted: false });
      return { projectId: project.id, attachmentId: input.attachmentId, deleted: false };
    }

    const task = await ctx.trx
      .selectFrom('ludy_kernel.task')
      .select(['id', 'checkout_run_id', 'lock_expires_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.task_id)
      .forUpdate()
      .executeTakeFirst();
    if (!task) throw taskNotFound();

    const pt = await ctx.trx
      .selectFrom('ludy_projects.project_task')
      .select(['id', 'task_id'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.project_task_id)
      .where('task_id', '=', task.id)
      .forUpdate()
      .executeTakeFirst();
    if (!pt) throw taskNotFound();
    assertTaskNotCheckedOut(task, ctx.now);

    const deletedRows = await ctx.trx
      .deleteFrom('ludy_projects.task_attachment')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning('id')
      .execute();
    const deleted = deletedRows.length > 0;

    ctx.audit({
      projectId: project.id,
      projectTaskId: pt.id,
      taskId: pt.task_id,
      attachmentId: input.attachmentId,
      filename: auditValue(TASK_ATTACHMENT, 'filename', existing.filename),
      deleted,
    });
    if (deleted) {
      await ctx.emit('projects.task.attachment.deleted', {
        projectId: project.id,
        taskId: pt.task_id,
        attachmentId: existing.id,
      });
    }
    return { projectId: project.id, attachmentId: input.attachmentId, deleted };
  },
});

export const projectAttachmentSetPortalCurated = defineCommand({
  name: 'projects.attachment.set_portal_curated',
  input: zProjectAttachmentSetPortalCuratedInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [tableWrite(TABLES, 'ludy_projects', 'task_attachment', ['portal_curated', 'updated_at'])],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectAttachmentSetPortalCuratedResult> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.task_attachment')
      .select(['id', 'project_task_id', 'task_id', 'filename'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.attachmentId)
      .executeTakeFirst();
    if (!existing) throw attachmentNotFound();

    // Canonical lock order: ludy_kernel.task -> ludy_projects.project_task.
    const task = await ctx.trx
      .selectFrom('ludy_kernel.task')
      .select(['id', 'checkout_run_id', 'lock_expires_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.task_id)
      .forUpdate()
      .executeTakeFirst();
    if (!task) throw taskNotFound();

    const pt = await ctx.trx
      .selectFrom('ludy_projects.project_task')
      .select(['id', 'task_id'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.project_task_id)
      .where('task_id', '=', task.id)
      .forUpdate()
      .executeTakeFirst();
    if (!pt) throw taskNotFound();
    assertTaskNotCheckedOut(task, ctx.now);

    const updated = await ctx.trx
      .updateTable('ludy_projects.task_attachment')
      .set({
        portal_curated: input.portalCurated,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning([
        'id',
        'project_id',
        'project_task_id',
        'task_id',
        'uploaded_by',
        'filename',
        'content_type',
        'size_bytes',
        'sha256',
        'portal_curated',
        'comment_id',
        'created_at',
      ])
      .executeTakeFirstOrThrow();

    const portalCurated = updated.portal_curated;
    ctx.audit({
      projectId: project.id,
      projectTaskId: pt.id,
      taskId: pt.task_id,
      attachmentId: updated.id,
      filename: auditValue(TASK_ATTACHMENT, 'filename', updated.filename),
      portalCurated,
    });
    await ctx.emit('projects.attachment.portal_curated_updated', {
      projectId: project.id,
      taskId: pt.task_id,
      attachmentId: updated.id,
      portalCurated,
    });
    return { attachment: toAttachmentView(updated) };
  },
});

export const projectTaskAttachmentCommands = [
  projectTaskAttachmentCreate,
  projectTaskAttachmentDelete,
  projectAttachmentSetPortalCurated,
] as const;
export const projectTaskAttachmentQueries = [
  projectTaskAttachmentList,
  projectTaskAttachmentDownloadMeta,
] as const;
