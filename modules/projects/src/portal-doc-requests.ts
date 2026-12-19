// SPDX-License-Identifier: AGPL-3.0-only
// Projects Client Portal Document Requests commands and queries (#10250 Wave 32B Slice 1).
// Every state change runs through Runtime.execute() in ludy_tenant context so #285 agent_write_guard
// and #2604 project_visibility hold on every read and write.
import {
  PROJECT_PORTAL_DOC_REQUESTS_MAX,
  auditValue,
  tableWrite,
  zProjectPortalDocRequestCreateInput,
  zProjectPortalDocRequestDeleteInput,
  zProjectPortalDocRequestDownloadMetaInput,
  zProjectPortalDocRequestListInput,
  zProjectPortalDocRequestReviewInput,
  type ProjectPortalDocRequestDeleteResult,
  type ProjectPortalDocRequestDownloadMetaResult,
  type ProjectPortalDocRequestListResult,
  type ProjectPortalDocRequestMutateResult,
  type ProjectPortalDocRequestStatus,
  type ProjectPortalDocumentRequestItem,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { projectsManifest } from './manifest.ts';
import {
  READERS,
  WRITERS,
  assertNotArchived,
  canManageProject,
  canWriteProject,
  loadProject,
  memberProfilesMap,
  userOf,
  type ProjectRow,
  type Trx,
} from './shared.ts';

const TABLES = projectsManifest.tables;
const DOC_REQUEST_COLS = TABLES.ludy_projects.portal_document_request;

const portalLinkNotFound = () =>
  new DomainError('PORTAL_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết cổng khách hàng');
const portalTaskNotFound = () =>
  new DomainError('PORTAL_TASK_NOT_FOUND', 404, 'Không tìm thấy công việc trong cổng khách hàng');
const docRequestNotFound = () =>
  new DomainError('PORTAL_DOC_REQUEST_NOT_FOUND', 404, 'Không tìm thấy yêu cầu tài liệu');

async function hasProjectWriteMembership(
  trx: Trx,
  orgId: string,
  project: ProjectRow,
  role: Parameters<typeof canManageProject>[0],
  userId: string,
): Promise<boolean> {
  if (role === null || role === 'viewer') return false;
  if (role === 'owner' || role === 'admin') return true;
  if (project.visibility !== 'private') return true;
  const member = await trx
    .selectFrom('ludy_projects.project_member')
    .select('id')
    .where('org_id', '=', orgId)
    .where('project_id', '=', project.id)
    .where('user_id', '=', userId)
    .executeTakeFirst();
  return Boolean(member);
}

function canManageDocRequestLink(
  role: Parameters<typeof canManageProject>[0],
  project: ProjectRow,
  userId: string,
  hasWriteMembership: boolean,
  linkCreatedBy: string,
): boolean {
  if (!hasWriteMembership) return false;
  if (!canWriteProject(role, project.status)) return false;
  if (canManageProject(role, userId, project.owner_user_id)) return true;
  return role !== null && role !== 'viewer' && linkCreatedBy === userId;
}

async function assertCanManageDocRequestLink(
  trx: Trx,
  orgId: string,
  role: Parameters<typeof canManageProject>[0],
  project: ProjectRow,
  userId: string,
  linkCreatedBy: string,
  action: string,
): Promise<void> {
  const hasMembership = await hasProjectWriteMembership(trx, orgId, project, role, userId);
  if (!canManageDocRequestLink(role, project, userId, hasMembership, linkCreatedBy)) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      `Chỉ người tạo liên kết, người phụ trách dự án, quản trị viên hoặc chủ sở hữu mới được ${action}`,
    );
  }
}

const DOC_REQUEST_SELECT = [
  'id',
  'portal_link_id',
  'project_id',
  'portal_task_id',
  'title',
  'description',
  'due_on',
  'status',
  'reupload_note',
  'storage_key',
  'filename',
  'content_type',
  'size_bytes',
  'uploaded_at',
  'uploader_name',
  'tainted',
  'reviewed_by',
  'reviewed_at',
  'created_by',
  'created_at',
  'updated_at',
] as const;

interface DocRequestRow {
  id: string;
  portal_link_id: string;
  project_id: string;
  portal_task_id: string | null;
  title: string;
  description: string | null;
  due_on: string | null;
  status: ProjectPortalDocRequestStatus;
  reupload_note: string | null;
  storage_key: string | null;
  filename: string | null;
  content_type: string | null;
  size_bytes: string | null;
  uploaded_at: Date | null;
  uploader_name: string | null;
  tainted: boolean;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

function toDocRequestItem(
  row: DocRequestRow,
  profiles: Map<string, { displayName: string; email: string }>,
): ProjectPortalDocumentRequestItem {
  return {
    id: row.id,
    portalLinkId: row.portal_link_id,
    projectId: row.project_id,
    portalTaskId: row.portal_task_id,
    title: row.title,
    description: row.description,
    dueOn: row.due_on,
    status: row.status,
    reuploadNote: row.reupload_note,
    hasFile: row.storage_key !== null,
    filename: row.filename,
    contentType: row.content_type,
    sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
    uploadedAt: row.uploaded_at ? row.uploaded_at.toISOString() : null,
    uploaderName: row.uploader_name,
    tainted: row.tainted,
    reviewedBy: row.reviewed_by,
    reviewedByName: row.reviewed_by ? (profiles.get(row.reviewed_by)?.displayName ?? null) : null,
    reviewedAt: row.reviewed_at ? row.reviewed_at.toISOString() : null,
    createdBy: row.created_by,
    createdByName: row.created_by ? (profiles.get(row.created_by)?.displayName ?? null) : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export const projectPortalDocRequestList = defineQuery({
  name: 'projects.portal.doc_request.list',
  input: zProjectPortalDocRequestListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectPortalDocRequestListResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId);

    let linkCreatedBy: string | null = null;
    if (input.portalLinkId) {
      const link = await ctx.trx
        .selectFrom('ludy_projects.portal_link')
        .select(['id', 'created_by'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', input.portalLinkId)
        .executeTakeFirst();
      if (!link) throw portalLinkNotFound();
      linkCreatedBy = link.created_by;
    }

    let query = ctx.trx
      .selectFrom('ludy_projects.portal_document_request')
      .select(DOC_REQUEST_SELECT)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id);

    if (input.portalLinkId) {
      query = query.where('portal_link_id', '=', input.portalLinkId);
    }

    const rows = await query
      .orderBy('due_on', 'asc')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(PROJECT_PORTAL_DOC_REQUESTS_MAX)
      .execute();

    const userIds = new Set<string>();
    for (const r of rows) {
      if (r.created_by) userIds.add(r.created_by);
      if (r.reviewed_by) userIds.add(r.reviewed_by);
    }
    const profiles = await memberProfilesMap(ctx.trx, ctx.orgId, [...userIds]);
    const hasMembership = await hasProjectWriteMembership(ctx.trx, ctx.orgId, project, ctx.role, userId);
    const canManage = linkCreatedBy
      ? canManageDocRequestLink(ctx.role, project, userId, hasMembership, linkCreatedBy)
      : hasMembership &&
        canWriteProject(ctx.role, project.status) &&
        canManageProject(ctx.role, userId, project.owner_user_id);

    return {
      canManage,
      requests: rows.map((r) => toDocRequestItem(r, profiles)),
    };
  },
});

export const projectPortalDocRequestCreate = defineCommand({
  name: 'projects.portal.doc_request.create',
  input: zProjectPortalDocRequestCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'portal_document_request', [
      'org_id',
      'id',
      'project_id',
      'portal_link_id',
      'portal_task_id',
      'title',
      'description',
      'due_on',
      'status',
      'tainted',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectPortalDocRequestMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    const link = await ctx.trx
      .selectFrom('ludy_projects.portal_link')
      .select(['id', 'created_by', 'revoked_at', 'expires_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.portalLinkId)
      .forUpdate()
      .executeTakeFirst();
    if (!link) throw portalLinkNotFound();

    await assertCanManageDocRequestLink(
      ctx.trx,
      ctx.orgId,
      ctx.role,
      project,
      userId,
      link.created_by,
      'tạo yêu cầu tài liệu trên cổng khách hàng',
    );
    if (link.revoked_at !== null) {
      throw new DomainError('PORTAL_LINK_REVOKED', 422, 'Liên kết cổng khách hàng đã bị thu hồi');
    }
    if (link.expires_at <= ctx.now) {
      throw new DomainError('PORTAL_LINK_EXPIRED', 422, 'Liên kết cổng khách hàng đã hết hạn');
    }

    const portalTaskId = input.portalTaskId ?? null;
    if (portalTaskId !== null) {
      const pt = await ctx.trx
        .selectFrom('ludy_projects.portal_task')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('portal_link_id', '=', link.id)
        .where('id', '=', portalTaskId)
        .executeTakeFirst();
      if (!pt) throw portalTaskNotFound();
    }

    const existingCount = await ctx.trx
      .selectFrom('ludy_projects.portal_document_request')
      .select(({ fn }) => fn.countAll<string>().as('n'))
      .where('org_id', '=', ctx.orgId)
      .where('portal_link_id', '=', link.id)
      .executeTakeFirst();
    if (Number(existingCount?.n ?? 0) >= PROJECT_PORTAL_DOC_REQUESTS_MAX) {
      throw new DomainError(
        'PORTAL_DOC_REQUESTS_MAX',
        422,
        `Mỗi liên kết cổng khách hàng chỉ hỗ trợ tối đa ${PROJECT_PORTAL_DOC_REQUESTS_MAX} yêu cầu tài liệu`,
      );
    }

    const description =
      input.description !== undefined && input.description !== null && input.description.length > 0
        ? input.description
        : null;

    const row = await ctx.trx
      .insertInto('ludy_projects.portal_document_request')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        portal_link_id: link.id,
        portal_task_id: portalTaskId,
        title: input.title,
        description,
        due_on: input.dueOn ?? null,
        status: 'requested',
        tainted: true,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(DOC_REQUEST_SELECT)
      .executeTakeFirstOrThrow();

    const profiles = await memberProfilesMap(ctx.trx, ctx.orgId, [userId]);

    ctx.audit({
      projectId: project.id,
      portalLinkId: link.id,
      requestId: row.id,
      portalTaskId: row.portal_task_id,
      title: auditValue(DOC_REQUEST_COLS, 'title', row.title),
      dueOn: row.due_on,
    });
    await ctx.emit('projects.portal.doc_request.created', {
      projectId: project.id,
      portalLinkId: link.id,
      requestId: row.id,
    });

    return { request: toDocRequestItem(row, profiles) };
  },
});

export const projectPortalDocRequestReview = defineCommand({
  name: 'projects.portal.doc_request.review',
  input: zProjectPortalDocRequestReviewInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'portal_document_request', [
      'status',
      'reupload_note',
      'reviewed_by',
      'reviewed_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.portal_document_request', id: input.requestId }),
  handler: async (ctx, input): Promise<ProjectPortalDocRequestMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.portal_document_request')
      .select(DOC_REQUEST_SELECT)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.requestId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw docRequestNotFound();

    const link = await ctx.trx
      .selectFrom('ludy_projects.portal_link')
      .select(['id', 'created_by'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.portal_link_id)
      .executeTakeFirst();
    if (!link) throw portalLinkNotFound();

    await assertCanManageDocRequestLink(
      ctx.trx,
      ctx.orgId,
      ctx.role,
      project,
      userId,
      link.created_by,
      'duyệt tài liệu khách hàng tải lên',
    );

    if (existing.storage_key === null || existing.status === 'requested') {
      throw new DomainError('DOC_REQUEST_NO_UPLOAD', 422, 'Khách hàng chưa tải tài liệu lên cho yêu cầu này');
    }
    if (existing.status !== 'uploaded') {
      throw new DomainError(
        'DOC_REQUEST_NOT_REVIEWABLE',
        409,
        'Chỉ có thể duyệt yêu cầu đang ở trạng thái đã tải lên',
      );
    }

    const nextStatus: ProjectPortalDocRequestStatus =
      input.action === 'accept' ? 'accepted' : 'reupload_requested';
    const trimmedNote = typeof input.reuploadNote === 'string' ? input.reuploadNote.trim() : '';
    if (input.action === 'request_reupload' && trimmedNote.length === 0) {
      throw new DomainError(
        'REUPLOAD_NOTE_REQUIRED',
        422,
        'Vui lòng nhập lý do yêu cầu khách hàng tải lại tài liệu',
      );
    }
    const nextNote = input.action === 'request_reupload' ? trimmedNote : null;

    const updated = await ctx.trx
      .updateTable('ludy_projects.portal_document_request')
      .set({
        status: nextStatus,
        reupload_note: nextNote,
        reviewed_by: userId,
        reviewed_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(DOC_REQUEST_SELECT)
      .executeTakeFirstOrThrow();

    const ids = [userId, ...(updated.created_by ? [updated.created_by] : [])];
    const profiles = await memberProfilesMap(ctx.trx, ctx.orgId, ids);

    ctx.audit({
      projectId: project.id,
      portalLinkId: existing.portal_link_id,
      requestId: updated.id,
      action: input.action,
      previousStatus: existing.status,
      status: updated.status,
      reuploadNote: nextNote !== null ? auditValue(DOC_REQUEST_COLS, 'reupload_note', nextNote) : null,
    });
    await ctx.emit('projects.portal.doc_request.reviewed', {
      projectId: project.id,
      portalLinkId: existing.portal_link_id,
      requestId: updated.id,
      status: updated.status,
    });

    return { request: toDocRequestItem(updated, profiles) };
  },
});

export const projectPortalDocRequestDelete = defineCommand({
  name: 'projects.portal.doc_request.delete',
  input: zProjectPortalDocRequestDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'portal_document_request', ['org_id', 'project_id', 'id']),
    // AFTER DELETE trigger portal_document_request_enqueue_cleanup enqueues OLD.storage_key for async worker cleanup.
    tableWrite(TABLES, 'ludy_projects', 'task_attachment_blob_cleanup', [
      'org_id',
      'storage_key',
      'queued_at',
      'not_before',
    ]),
  ],
  target: (input) => ({ type: 'projects.portal_document_request', id: input.requestId }),
  handler: async (ctx, input): Promise<ProjectPortalDocRequestDeleteResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.portal_document_request')
      .select(['id', 'portal_link_id', 'title', 'storage_key'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.requestId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw docRequestNotFound();

    const link = await ctx.trx
      .selectFrom('ludy_projects.portal_link')
      .select(['id', 'created_by'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.portal_link_id)
      .executeTakeFirst();
    if (!link) throw portalLinkNotFound();

    await assertCanManageDocRequestLink(
      ctx.trx,
      ctx.orgId,
      ctx.role,
      project,
      userId,
      link.created_by,
      'xóa yêu cầu tài liệu trên cổng khách hàng',
    );

    await ctx.trx
      .deleteFrom('ludy_projects.portal_document_request')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      projectId: project.id,
      portalLinkId: existing.portal_link_id,
      requestId: existing.id,
      title: auditValue(DOC_REQUEST_COLS, 'title', existing.title),
      hadFile: existing.storage_key !== null,
    });
    await ctx.emit('projects.portal.doc_request.deleted', {
      projectId: project.id,
      portalLinkId: existing.portal_link_id,
      requestId: existing.id,
    });

    return { id: existing.id, deleted: true };
  },
});

export const projectPortalDocRequestDownloadMeta = defineQuery({
  name: 'projects.portal.doc_request.download_meta',
  input: zProjectPortalDocRequestDownloadMetaInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectPortalDocRequestDownloadMetaResult> => {
    userOf(ctx.actor);
    const row = await ctx.trx
      .selectFrom('ludy_projects.portal_document_request')
      .select(['id', 'project_id', 'storage_key', 'filename', 'content_type', 'size_bytes', 'sha256', 'tainted'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .executeTakeFirst();
    if (
      !row ||
      row.storage_key === null ||
      row.filename === null ||
      row.content_type === null ||
      row.size_bytes === null ||
      row.sha256 === null
    ) {
      throw docRequestNotFound();
    }

    return {
      id: row.id,
      projectId: row.project_id,
      storageKey: row.storage_key,
      filename: row.filename,
      contentType: row.content_type,
      sizeBytes: Number(row.size_bytes),
      sha256: row.sha256,
      tainted: true,
    };
  },
});

export const projectPortalDocRequestCommands = [
  projectPortalDocRequestCreate,
  projectPortalDocRequestReview,
  projectPortalDocRequestDelete,
] as const;

export const projectPortalDocRequestQueries = [
  projectPortalDocRequestList,
  projectPortalDocRequestDownloadMeta,
] as const;
