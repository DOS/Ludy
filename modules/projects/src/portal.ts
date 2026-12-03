// SPDX-License-Identifier: AGPL-3.0-only
// Projects Client Portals Slice 1 commands and queries (Refs #5893, parent #2603, ADR-0062).
// Every state change runs through Runtime.execute() in ludy_tenant context so #285 agent_write_guard,
// #2604 project_visibility, and task le_scope hold on every read and write.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  PROJECT_PORTAL_EXPIRY_DAYS_MAX,
  PROJECT_PORTAL_EXPIRY_DAYS_MIN,
  PROJECT_PORTAL_LINKS_MAX,
  PROJECT_PORTAL_TASKS_MAX,
  auditValue,
  tableWrite,
  zProjectPortalLinkCreateInput,
  zProjectPortalLinkListInput,
  zProjectPortalLinkRevokeInput,
  zProjectPortalLinkRotateInput,
  zProjectPortalLinkUpdateInput,
  zProjectPortalTaskAddInput,
  zProjectPortalTaskRemoveInput,
  zProjectPortalTaskReorderInput,
  zProjectPortalTaskUpdateInput,
  type ProjectPortalLinkItem,
  type ProjectPortalLinkListResult,
  type ProjectPortalLinkMutateResult,
  type ProjectPortalLinkState,
  type ProjectPortalTaskItem,
  type ProjectPortalTaskMutateResult,
  type ProjectPortalTaskRemoveResult,
  type ProjectPortalTaskReorderResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';
import { projectsManifest } from './manifest.ts';

type PortalTaskStatus = NonNullable<ProjectPortalTaskItem['taskStatus']>;
import {
  READERS,
  WRITERS,
  assertNotArchived,
  canManageProject,
  canWriteProject,
  descriptionOf,
  loadProject,
  memberProfilesMap,
  taskNotFound,
  userOf,
  type ProjectRow,
  type Trx,
} from './shared.ts';

const TABLES = projectsManifest.tables;
const PORTAL_LINK_COLS = TABLES.ludy_projects.portal_link;
const PORTAL_TASK_COLS = TABLES.ludy_projects.portal_task;

const portalLinkNotFound = () =>
  new DomainError('PORTAL_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết cổng khách hàng');
const portalTaskNotFound = () =>
  new DomainError('PORTAL_TASK_NOT_FOUND', 404, 'Không tìm thấy công việc trong cổng khách hàng');

// A task made from a meeting (a source_ref of type meetings.*, set by kernel code, never by a caller) carries a title written from what was said in a meeting whose audience is not the client's. The public
// view shows such a task only under the title the member wrote for the client (#6107), so adding it, or editing it later, needs one.
const taskFromMeeting = (sourceRef: unknown): boolean => {
  if (typeof sourceRef !== 'object' || sourceRef === null) return false;
  // Directly (a meetings.* type), or as an occurrence of a recurring series whose origin was one (`via`, kept by projects.recurring.advance).
  const { type, via } = sourceRef as { type?: unknown; via?: unknown };
  return (typeof type === 'string' && type.startsWith('meetings.')) || (typeof via === 'string' && via.startsWith('meetings.'));
};
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
// The same rule as the public view (portal_link_view, #6123): a task made from a meeting, directly or through a recurring series (`via`), or made from a roadmap item that a meeting signal supports.
async function needsClientTitle(trx: CommandContext['trx'], orgId: string, sourceRef: unknown): Promise<boolean> {
  if (taskFromMeeting(sourceRef)) return true;
  if (typeof sourceRef !== 'object' || sourceRef === null) return false;
  const { type, id } = sourceRef as { type?: unknown; id?: unknown };
  if (type !== 'projects.roadmap_item' || typeof id !== 'string' || !UUID_TEXT.test(id)) return false;
  const signal = await trx
    .selectFrom('ludy_projects.roadmap_signal')
    .select('id')
    .where('org_id', '=', orgId)
    .where('roadmap_item_id', '=', id)
    .where('source_type', '=', 'meetings.meeting')
    .limit(1)
    .executeTakeFirst();
  return signal !== undefined;
}
const clientTitleRequired = () =>
  new DomainError('PORTAL_CLIENT_TITLE_REQUIRED', 422, 'Công việc này được tạo từ một cuộc họp: hãy viết tiêu đề dành cho khách trước khi chia sẻ');

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function linkState(revokedAt: Date | string | null, expiresAt: Date | string, now: Date): ProjectPortalLinkState {
  if (revokedAt !== null) return 'revoked';
  if (new Date(expiresAt).getTime() <= now.getTime()) return 'expired';
  return 'live';
}

function normalizeAllowedEmails(emails: readonly string[] | null | undefined): string[] | null {
  if (!emails || emails.length === 0) return null;
  const deduped = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter((e) => e.length > 0))];
  return deduped.length > 0 ? deduped : null;
}

const zPortalTokenHash = z.string().regex(/^[0-9a-f]{64}$/);
const zPortalLinkCreateCommandInput = zProjectPortalLinkCreateInput.extend({
  tokenHash: zPortalTokenHash,
});
const zPortalLinkRotateCommandInput = zProjectPortalLinkRotateInput.extend({
  tokenHash: zPortalTokenHash,
});

interface PortalLinkRow {
  id: string;
  project_id: string;
  label: string;
  allowed_emails: string[] | null;
  allow_client_feedback: boolean;
  show_due_date: boolean;
  expires_at: Date | string;
  revoked_at: Date | string | null;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
}

async function loadPortalLink(trx: Trx, orgId: string, portalLinkId: string, lock = false): Promise<PortalLinkRow> {
  let q = trx
    .selectFrom('ludy_projects.portal_link')
    .select([
      'id',
      'project_id',
      'label',
      'allowed_emails',
      'allow_client_feedback',
      'show_due_date',
      'expires_at',
      'revoked_at',
      'created_by',
      'created_at',
      'updated_at',
    ])
    .where('org_id', '=', orgId)
    .where('id', '=', portalLinkId);
  if (lock) q = q.forUpdate();
  const row = await q.executeTakeFirst();
  if (!row) throw portalLinkNotFound();
  return row;
}

async function loadPortalTasksForLinks(
  trx: Trx,
  orgId: string,
  portalLinkIds: readonly string[],
): Promise<Map<string, ProjectPortalTaskItem[]>> {
  const byLink = new Map<string, ProjectPortalTaskItem[]>();
  if (portalLinkIds.length === 0) return byLink;

  const { rows } = await sql<{
    id: string;
    portal_link_id: string;
    project_id: string;
    task_id: string;
    client_title: string | null;
    client_summary: string | null;
    sort_order: number;
    added_by: string | null;
    created_at: Date | string;
    updated_at: Date | string;
    task_title: string | null;
    task_status: PortalTaskStatus | null;
    task_due: Date | string | null;
    visible_task_id: string | null;
  }>`
    SELECT
      pt.id,
      pt.portal_link_id,
      pt.project_id,
      pt.task_id,
      pt.client_title,
      pt.client_summary,
      pt.sort_order,
      pt.added_by,
      pt.created_at,
      pt.updated_at,
      t.id AS visible_task_id,
      t.title AS task_title,
      t.status AS task_status,
      t.due AS task_due
    FROM ludy_projects.portal_task pt
    LEFT JOIN ludy_kernel.task t
      ON t.org_id = pt.org_id
     AND t.id = pt.task_id
    WHERE pt.org_id = ${orgId}::uuid
      AND pt.portal_link_id = ANY(${portalLinkIds}::uuid[])
    ORDER BY pt.sort_order ASC, pt.created_at ASC, pt.id ASC`.execute(trx);

  for (const r of rows) {
    const list = byLink.get(r.portal_link_id) ?? [];
    list.push({
      id: r.id,
      portalLinkId: r.portal_link_id,
      projectId: r.project_id,
      taskId: r.task_id,
      clientTitle: r.client_title,
      clientSummary: r.client_summary,
      sortOrder: r.sort_order,
      addedBy: r.added_by,
      taskTitle: r.task_title,
      taskStatus: r.task_status,
      taskDue: r.task_due ? toIso(r.task_due) : null,
      hiddenByLegalEntity: r.visible_task_id === null,
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at),
    });
    byLink.set(r.portal_link_id, list);
  }
  return byLink;
}

function mapPortalLink(
  row: PortalLinkRow,
  tasks: ProjectPortalTaskItem[],
  createdByName: string | null,
  canManage: boolean,
  now: Date,
): ProjectPortalLinkItem {
  return {
    id: row.id,
    projectId: row.project_id,
    label: row.label,
    allowedEmails: row.allowed_emails,
    allowClientFeedback: row.allow_client_feedback,
    showDueDate: row.show_due_date,
    state: linkState(row.revoked_at, row.expires_at, now),
    expiresAt: toIso(row.expires_at),
    revokedAt: row.revoked_at ? toIso(row.revoked_at) : null,
    createdBy: row.created_by,
    createdByName,
    canManage,
    tasks,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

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

function canManageLink(
  role: Parameters<typeof canManageProject>[0],
  project: ProjectRow,
  userId: string,
  hasWriteMembership: boolean,
  linkCreatedBy: string,
  allowArchived = false,
): boolean {
  if (!hasWriteMembership) return false;
  if (!allowArchived && !canWriteProject(role, project.status)) return false;
  if (canManageProject(role, userId, project.owner_user_id)) return true;
  return role !== null && role !== 'viewer' && linkCreatedBy === userId;
}

async function assertCanManageLink(
  trx: Trx,
  orgId: string,
  role: Parameters<typeof canManageProject>[0],
  project: ProjectRow,
  userId: string,
  linkCreatedBy: string,
  action: string,
  allowArchived = false,
): Promise<void> {
  const hasMembership = await hasProjectWriteMembership(trx, orgId, project, role, userId);
  if (!canManageLink(role, project, userId, hasMembership, linkCreatedBy, allowArchived)) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      `Chỉ người tạo liên kết, người phụ trách dự án, quản trị viên hoặc chủ sở hữu mới được ${action}`,
    );
  }
}

export const projectPortalLinkList = defineQuery({
  name: 'projects.portal.link.list',
  input: zProjectPortalLinkListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectPortalLinkListResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId);
    const rows = await ctx.trx
      .selectFrom('ludy_projects.portal_link')
      .select([
        'id',
        'project_id',
        'label',
        'allowed_emails',
        'allow_client_feedback',
        'show_due_date',
        'expires_at',
        'revoked_at',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .orderBy(sql`revoked_at IS NULL`, 'desc')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(100)
      .execute();

    const creatorIds = rows.map((r) => r.created_by);
    const [profiles, tasksByLink, hasMembership] = await Promise.all([
      memberProfilesMap(ctx.trx, creatorIds),
      loadPortalTasksForLinks(
        ctx.trx,
        ctx.orgId,
        rows.map((r) => r.id),
      ),
      hasProjectWriteMembership(ctx.trx, ctx.orgId, project, ctx.role, userId),
    ]);

    const canManageProj = canManageProject(ctx.role, userId, project.owner_user_id);
    const now = new Date();
    const links = rows.map((r) => {
      const prof = profiles.get(r.created_by);
      const createdByName = prof?.displayName ?? prof?.email ?? null;
      return mapPortalLink(
        r,
        tasksByLink.get(r.id) ?? [],
        createdByName,
        // Keep `canManage` true on archived projects (paired with top-level `canWrite: false`) so UI hides edits/rotations while keeping emergency revoke available.
        canManageLink(ctx.role, project, userId, hasMembership, r.created_by, true),
        now,
      );
    });

    // The same rule as the public view and the add/update commands, for the tasks of this project (read under the caller's row security).
    const required = await sql<{ id: string }>`
      SELECT t.id
      FROM ludy_projects.project_task pjt
      JOIN ludy_kernel.task t ON t.org_id = pjt.org_id AND t.id = pjt.task_id
      WHERE pjt.org_id = ${ctx.orgId}::uuid
        AND pjt.project_id = ${project.id}::uuid
        AND COALESCE(
          pg_catalog.jsonb_typeof(t.source_ref) = 'object'
          AND (
            pg_catalog.left(t.source_ref ->> 'type', 9) = 'meetings.'
            OR pg_catalog.left(t.source_ref ->> 'via', 9) = 'meetings.'
            OR (
              t.source_ref ->> 'type' = 'projects.roadmap_item'
              AND EXISTS (
                SELECT 1 FROM ludy_projects.roadmap_signal rs
                WHERE rs.org_id = t.org_id
                  AND rs.roadmap_item_id = CASE
                    WHEN t.source_ref ->> 'id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (t.source_ref ->> 'id')::uuid
                  END
                  AND rs.source_type = 'meetings.meeting'
              )
            )
          ),
          false
        )
      ORDER BY t.id
      LIMIT 1000`.execute(ctx.trx);

    return {
      projectId: project.id,
      canWrite: canWriteProject(ctx.role, project.status),
      canManage: canManageProj,
      links,
      clientTitleRequiredTaskIds: required.rows.map((r) => r.id),
    };
  },
});

export const projectPortalLinkCreate = defineCommand({
  name: 'projects.portal.link.create',
  input: zPortalLinkCreateCommandInput,
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'portal_link', [
      'org_id',
      'id',
      'project_id',
      'label',
      'token_hash',
      'allowed_emails',
      'allow_client_feedback',
      'show_due_date',
      'expires_at',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectPortalLinkMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    const existingCountRow = await ctx.trx
      .selectFrom('ludy_projects.portal_link')
      .select(sql<string>`pg_catalog.count(*)::text`.as('count'))
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('revoked_at', 'is', null)
      .executeTakeFirst();
    if (Number(existingCountRow?.count ?? 0) >= PROJECT_PORTAL_LINKS_MAX) {
      throw new DomainError(
        'PORTAL_LINK_LIMIT_REACHED',
        422,
        'Dự án đã đạt giới hạn tối đa số liên kết cổng khách hàng',
      );
    }

    const allowedEmails = normalizeAllowedEmails(input.allowedEmails);
    const expiresAt = new Date(ctx.now.getTime() + input.expiresInDays * 86_400_000);
    const label = input.label.trim();

    const inserted = await ctx.trx
      .insertInto('ludy_projects.portal_link')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        label,
        token_hash: input.tokenHash,
        allowed_emails: allowedEmails,
        allow_client_feedback: input.allowClientFeedback,
        show_due_date: input.showDueDate,
        expires_at: expiresAt,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning([
        'id',
        'project_id',
        'label',
        'allowed_emails',
        'allow_client_feedback',
        'show_due_date',
        'expires_at',
        'revoked_at',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    const profiles = await memberProfilesMap(ctx.trx, [userId]);
    const prof = profiles.get(userId);
    const createdByName = prof?.displayName ?? prof?.email ?? null;

    ctx.audit({
      projectId: project.id,
      portalLinkId: inserted.id,
      label: auditValue(PORTAL_LINK_COLS, 'label', inserted.label),
      showDueDate: inserted.show_due_date,
      allowClientFeedback: inserted.allow_client_feedback,
      allowedEmailsCount: allowedEmails?.length ?? 0,
      expiresAt: toIso(inserted.expires_at),
    });
    await ctx.activity('projects.project', project.id, 'projects.portal_link_created', 'Đã tạo liên kết cổng khách hàng');

    return {
      link: mapPortalLink(inserted, [], createdByName, true, ctx.now),
    };
  },
});

export const projectPortalLinkUpdate = defineCommand({
  name: 'projects.portal.link.update',
  input: zProjectPortalLinkUpdateInput,
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'portal_link', [
      'label',
      'allowed_emails',
      'allow_client_feedback',
      'show_due_date',
      'expires_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.portal_link', id: input.portalLinkId }),
  handler: async (ctx, input): Promise<ProjectPortalLinkMutateResult> => {
    const userId = userOf(ctx.actor);
    const existing = await loadPortalLink(ctx.trx, ctx.orgId, input.portalLinkId, true);
    const project = await loadProject(ctx.trx, ctx.orgId, existing.project_id, 'share');
    assertNotArchived(project);
    await assertCanManageLink(ctx.trx, ctx.orgId, ctx.role, project, userId, existing.created_by, 'cập nhật liên kết');
    if (existing.revoked_at !== null) {
      throw new DomainError('PORTAL_LINK_REVOKED', 409, 'Liên kết cổng khách hàng đã bị thu hồi');
    }

    const nextLabel = input.label !== undefined ? input.label.trim() : existing.label;
    const nextAllowedEmails =
      input.allowedEmails !== undefined ? normalizeAllowedEmails(input.allowedEmails) : existing.allowed_emails;
    const nextAllowClientFeedback =
      input.allowClientFeedback !== undefined ? input.allowClientFeedback : existing.allow_client_feedback;
    const nextShowDueDate = input.showDueDate !== undefined ? input.showDueDate : existing.show_due_date;
    const nextExpiresAt =
      input.expiresInDays !== undefined
        ? new Date(ctx.now.getTime() + input.expiresInDays * 86_400_000)
        : existing.expires_at;

    const updated = await ctx.trx
      .updateTable('ludy_projects.portal_link')
      .set({
        label: nextLabel,
        allowed_emails: nextAllowedEmails,
        allow_client_feedback: nextAllowClientFeedback,
        show_due_date: nextShowDueDate,
        expires_at: nextExpiresAt,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning([
        'id',
        'project_id',
        'label',
        'allowed_emails',
        'allow_client_feedback',
        'show_due_date',
        'expires_at',
        'revoked_at',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    const [profiles, tasksByLink] = await Promise.all([
      memberProfilesMap(ctx.trx, [updated.created_by]),
      loadPortalTasksForLinks(ctx.trx, ctx.orgId, [updated.id]),
    ]);
    const prof = profiles.get(updated.created_by);
    const createdByName = prof?.displayName ?? prof?.email ?? null;

    ctx.audit({
      projectId: updated.project_id,
      portalLinkId: updated.id,
      label: auditValue(PORTAL_LINK_COLS, 'label', updated.label),
      showDueDate: updated.show_due_date,
      allowClientFeedback: updated.allow_client_feedback,
      allowedEmailsCount: updated.allowed_emails?.length ?? 0,
      expiresAt: toIso(updated.expires_at),
    });

    return {
      link: mapPortalLink(updated, tasksByLink.get(updated.id) ?? [], createdByName, true, ctx.now),
    };
  },
});

export const projectPortalLinkRotate = defineCommand({
  name: 'projects.portal.link.rotate',
  input: zPortalLinkRotateCommandInput,
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'portal_link', ['token_hash', 'expires_at', 'updated_at']),
  ],
  target: (input) => ({ type: 'projects.portal_link', id: input.portalLinkId }),
  handler: async (ctx, input): Promise<ProjectPortalLinkMutateResult> => {
    const userId = userOf(ctx.actor);
    const existing = await loadPortalLink(ctx.trx, ctx.orgId, input.portalLinkId, true);
    const project = await loadProject(ctx.trx, ctx.orgId, existing.project_id, 'share');
    assertNotArchived(project);
    await assertCanManageLink(ctx.trx, ctx.orgId, ctx.role, project, userId, existing.created_by, 'xoay vòng mã liên kết');
    if (existing.revoked_at !== null) {
      throw new DomainError('PORTAL_LINK_REVOKED', 409, 'Liên kết cổng khách hàng đã bị thu hồi');
    }

    const existingExpiresAt = new Date(existing.expires_at);
    const existingDurationDays = Math.max(
      PROJECT_PORTAL_EXPIRY_DAYS_MIN,
      Math.min(
        PROJECT_PORTAL_EXPIRY_DAYS_MAX,
        Math.round((existingExpiresAt.getTime() - new Date(existing.created_at).getTime()) / 86_400_000),
      ),
    );
    const expiresAt =
      input.expiresInDays !== undefined
        ? new Date(ctx.now.getTime() + input.expiresInDays * 86_400_000)
        : existingExpiresAt.getTime() > ctx.now.getTime()
          ? existingExpiresAt
          : new Date(ctx.now.getTime() + existingDurationDays * 86_400_000);

    const updated = await ctx.trx
      .updateTable('ludy_projects.portal_link')
      .set({
        token_hash: input.tokenHash,
        expires_at: expiresAt,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning([
        'id',
        'project_id',
        'label',
        'allowed_emails',
        'allow_client_feedback',
        'show_due_date',
        'expires_at',
        'revoked_at',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    const [profiles, tasksByLink] = await Promise.all([
      memberProfilesMap(ctx.trx, [updated.created_by]),
      loadPortalTasksForLinks(ctx.trx, ctx.orgId, [updated.id]),
    ]);
    const prof = profiles.get(updated.created_by);
    const createdByName = prof?.displayName ?? prof?.email ?? null;

    ctx.audit({
      projectId: updated.project_id,
      portalLinkId: updated.id,
      rotated: true,
      expiresAt: toIso(updated.expires_at),
    });
    await ctx.activity('projects.project', updated.project_id, 'projects.portal_link_rotated', 'Đã đổi mã liên kết cổng khách hàng');

    return {
      link: mapPortalLink(updated, tasksByLink.get(updated.id) ?? [], createdByName, true, ctx.now),
    };
  },
});

export const projectPortalLinkRevoke = defineCommand({
  name: 'projects.portal.link.revoke',
  input: zProjectPortalLinkRevokeInput,
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  writes: [tableWrite(TABLES, 'ludy_projects', 'portal_link', ['revoked_at', 'updated_at'])],
  target: (input) => ({ type: 'projects.portal_link', id: input.portalLinkId }),
  handler: async (ctx, input): Promise<ProjectPortalLinkMutateResult> => {
    const userId = userOf(ctx.actor);
    const existing = await loadPortalLink(ctx.trx, ctx.orgId, input.portalLinkId, true);
    const project = await loadProject(ctx.trx, ctx.orgId, existing.project_id, 'share');
    // Intentional security kill-switch: live public tokens remain reachable on archived projects unless revoked,
    // so creator/owner/admin/org-owner must be able to revoke without unarchiving (`allowArchived = true`).
    await assertCanManageLink(ctx.trx, ctx.orgId, ctx.role, project, userId, existing.created_by, 'thu hồi liên kết', true);

    const updated =
      existing.revoked_at !== null
        ? existing
        : await ctx.trx
            .updateTable('ludy_projects.portal_link')
            .set({
              revoked_at: ctx.now,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', existing.id)
            .returning([
              'id',
              'project_id',
              'label',
              'allowed_emails',
              'allow_client_feedback',
              'show_due_date',
              'expires_at',
              'revoked_at',
              'created_by',
              'created_at',
              'updated_at',
            ])
            .executeTakeFirstOrThrow();

    const [profiles, tasksByLink] = await Promise.all([
      memberProfilesMap(ctx.trx, [updated.created_by]),
      loadPortalTasksForLinks(ctx.trx, ctx.orgId, [updated.id]),
    ]);
    const prof = profiles.get(updated.created_by);
    const createdByName = prof?.displayName ?? prof?.email ?? null;

    ctx.audit({
      projectId: updated.project_id,
      portalLinkId: updated.id,
      revoked: true,
    });
    if (existing.revoked_at === null) {
      await ctx.activity('projects.project', updated.project_id, 'projects.portal_link_revoked', 'Đã thu hồi liên kết cổng khách hàng');
    }

    return {
      link: mapPortalLink(updated, tasksByLink.get(updated.id) ?? [], createdByName, true, ctx.now),
    };
  },
});

export const projectPortalTaskAdd = defineCommand({
  name: 'projects.portal.task.add',
  input: zProjectPortalTaskAddInput,
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'portal_task', [
      'org_id',
      'id',
      'portal_link_id',
      'project_id',
      'task_id',
      'client_title',
      'client_summary',
      'sort_order',
      'added_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.portal_link', id: input.portalLinkId }),
  handler: async (ctx, input): Promise<ProjectPortalTaskMutateResult> => {
    const userId = userOf(ctx.actor);
    const link = await loadPortalLink(ctx.trx, ctx.orgId, input.portalLinkId, true);
    const project = await loadProject(ctx.trx, ctx.orgId, link.project_id, 'share');
    assertNotArchived(project);
    await assertCanManageLink(
      ctx.trx,
      ctx.orgId,
      ctx.role,
      project,
      userId,
      link.created_by,
      'chỉnh sửa danh sách công việc của liên kết',
    );
    if (link.revoked_at !== null) {
      throw new DomainError('PORTAL_LINK_REVOKED', 409, 'Liên kết cổng khách hàng đã bị thu hồi');
    }

    const ptRow = await ctx.trx
      .selectFrom('ludy_projects.project_task')
      .select(['task_id'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('task_id', '=', input.taskId)
      .executeTakeFirst();
    if (!ptRow) throw taskNotFound();

    // Reads ludy_kernel.task under caller RLS (le_scope + private_project_scope).
    const taskRow = await ctx.trx
      .selectFrom('ludy_kernel.task')
      .select(['id', 'title', 'status', 'due', 'source_ref'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.taskId)
      .executeTakeFirst();
    if (!taskRow) throw taskNotFound();
    if (!input.clientTitle?.trim() && (await needsClientTitle(ctx.trx, ctx.orgId, taskRow.source_ref))) throw clientTitleRequired();

    const existingRows = await ctx.trx
      .selectFrom('ludy_projects.portal_task')
      .select(['id', 'task_id', 'sort_order'])
      .where('org_id', '=', ctx.orgId)
      .where('portal_link_id', '=', link.id)
      .execute();

    if (existingRows.some((r) => r.task_id === input.taskId)) {
      throw new DomainError('PORTAL_TASK_ALREADY_EXISTS', 409, 'Công việc này đã được thêm vào cổng khách hàng');
    }
    if (existingRows.length >= PROJECT_PORTAL_TASKS_MAX) {
      throw new DomainError(
        'PORTAL_TASK_LIMIT_REACHED',
        422,
        'Liên kết cổng khách hàng đã đạt giới hạn tối đa 200 công việc',
      );
    }

    const maxOrder = existingRows.reduce((acc, r) => (r.sort_order > acc ? r.sort_order : acc), -1);
    const clientTitle = input.clientTitle ? input.clientTitle.trim() : null;
    const clientSummary = descriptionOf(input.clientSummary);

    const inserted = await ctx.trx
      .insertInto('ludy_projects.portal_task')
      .values({
        org_id: ctx.orgId,
        portal_link_id: link.id,
        project_id: project.id,
        task_id: taskRow.id,
        client_title: clientTitle,
        client_summary: clientSummary,
        sort_order: maxOrder + 1,
        added_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning([
        'id',
        'portal_link_id',
        'project_id',
        'task_id',
        'client_title',
        'client_summary',
        'sort_order',
        'added_by',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    ctx.audit({
      projectId: project.id,
      portalLinkId: link.id,
      portalTaskId: inserted.id,
      taskId: taskRow.id,
      clientTitle: auditValue(PORTAL_TASK_COLS, 'client_title', inserted.client_title),
      clientSummary: auditValue(PORTAL_TASK_COLS, 'client_summary', inserted.client_summary),
    });

    return {
      portalTask: {
        id: inserted.id,
        portalLinkId: inserted.portal_link_id,
        projectId: inserted.project_id,
        taskId: inserted.task_id,
        clientTitle: inserted.client_title,
        clientSummary: inserted.client_summary,
        sortOrder: inserted.sort_order,
        addedBy: inserted.added_by,
        taskTitle: taskRow.title,
        taskStatus: taskRow.status as PortalTaskStatus,
        taskDue: taskRow.due ? toIso(taskRow.due) : null,
        hiddenByLegalEntity: false,
        createdAt: toIso(inserted.created_at),
        updatedAt: toIso(inserted.updated_at),
      },
    };
  },
});

export const projectPortalTaskUpdate = defineCommand({
  name: 'projects.portal.task.update',
  input: zProjectPortalTaskUpdateInput,
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  writes: [tableWrite(TABLES, 'ludy_projects', 'portal_task', ['client_title', 'client_summary', 'updated_at'])],
  target: (input) => ({ type: 'projects.portal_task', id: input.portalTaskId }),
  handler: async (ctx, input): Promise<ProjectPortalTaskMutateResult> => {
    const userId = userOf(ctx.actor);
    const preview = await ctx.trx
      .selectFrom('ludy_projects.portal_task')
      .select(['id', 'portal_link_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.portalTaskId)
      .executeTakeFirst();
    if (!preview) throw portalTaskNotFound();

    const link = await loadPortalLink(ctx.trx, ctx.orgId, preview.portal_link_id, true);
    const project = await loadProject(ctx.trx, ctx.orgId, link.project_id, 'share');
    assertNotArchived(project);
    await assertCanManageLink(
      ctx.trx,
      ctx.orgId,
      ctx.role,
      project,
      userId,
      link.created_by,
      'cập nhật nội dung công việc trên liên kết',
    );
    if (link.revoked_at !== null) {
      throw new DomainError('PORTAL_LINK_REVOKED', 409, 'Liên kết cổng khách hàng đã bị thu hồi');
    }

    const existing = await ctx.trx
      .selectFrom('ludy_projects.portal_task')
      .select(['id', 'portal_link_id', 'project_id', 'task_id', 'client_title', 'client_summary', 'sort_order', 'added_by', 'created_at', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.portalTaskId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw portalTaskNotFound();

    const taskRow = await ctx.trx
      .selectFrom('ludy_kernel.task')
      .select(['id', 'title', 'status', 'due', 'source_ref'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.task_id)
      .executeTakeFirst();
    if (!taskRow) throw taskNotFound();

    const nextClientTitle =
      input.clientTitle === undefined
        ? existing.client_title
        : input.clientTitle === null
          ? null
          : input.clientTitle.trim();
    if ((nextClientTitle === null || nextClientTitle === '') && (await needsClientTitle(ctx.trx, ctx.orgId, taskRow.source_ref))) throw clientTitleRequired();
    const nextClientSummary =
      input.clientSummary === undefined ? existing.client_summary : descriptionOf(input.clientSummary);

    const updated = await ctx.trx
      .updateTable('ludy_projects.portal_task')
      .set({
        client_title: nextClientTitle,
        client_summary: nextClientSummary,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning([
        'id',
        'portal_link_id',
        'project_id',
        'task_id',
        'client_title',
        'client_summary',
        'sort_order',
        'added_by',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    ctx.audit({
      projectId: updated.project_id,
      portalLinkId: updated.portal_link_id,
      portalTaskId: updated.id,
      taskId: updated.task_id,
      clientTitle: auditValue(PORTAL_TASK_COLS, 'client_title', updated.client_title),
      clientSummary: auditValue(PORTAL_TASK_COLS, 'client_summary', updated.client_summary),
    });

    return {
      portalTask: {
        id: updated.id,
        portalLinkId: updated.portal_link_id,
        projectId: updated.project_id,
        taskId: updated.task_id,
        clientTitle: updated.client_title,
        clientSummary: updated.client_summary,
        sortOrder: updated.sort_order,
        addedBy: updated.added_by,
        taskTitle: taskRow.title,
        taskStatus: taskRow.status as PortalTaskStatus,
        taskDue: taskRow.due ? toIso(taskRow.due) : null,
        hiddenByLegalEntity: false,
        createdAt: toIso(updated.created_at),
        updatedAt: toIso(updated.updated_at),
      },
    };
  },
});

export const projectPortalTaskRemove = defineCommand({
  name: 'projects.portal.task.remove',
  input: zProjectPortalTaskRemoveInput,
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  writes: [tableWrite(TABLES, 'ludy_projects', 'portal_task', ['org_id', 'id'])],
  target: (input) => ({ type: 'projects.portal_task', id: input.portalTaskId }),
  handler: async (ctx, input): Promise<ProjectPortalTaskRemoveResult> => {
    const userId = userOf(ctx.actor);
    const preview = await ctx.trx
      .selectFrom('ludy_projects.portal_task')
      .select(['id', 'portal_link_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.portalTaskId)
      .executeTakeFirst();
    if (!preview) throw portalTaskNotFound();

    const link = await loadPortalLink(ctx.trx, ctx.orgId, preview.portal_link_id, true);
    const project = await loadProject(ctx.trx, ctx.orgId, link.project_id, 'share');
    assertNotArchived(project);
    await assertCanManageLink(
      ctx.trx,
      ctx.orgId,
      ctx.role,
      project,
      userId,
      link.created_by,
      'gỡ công việc khỏi liên kết',
    );

    const existing = await ctx.trx
      .selectFrom('ludy_projects.portal_task')
      .select(['id', 'portal_link_id', 'project_id', 'task_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.portalTaskId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw portalTaskNotFound();

    await ctx.trx
      .deleteFrom('ludy_projects.portal_task')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      projectId: existing.project_id,
      portalLinkId: existing.portal_link_id,
      portalTaskId: existing.id,
      taskId: existing.task_id,
      removed: true,
    });

    return { portalTaskId: existing.id, removed: true };
  },
});

export const projectPortalTaskReorder = defineCommand({
  name: 'projects.portal.task.reorder',
  input: zProjectPortalTaskReorderInput,
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  writes: [tableWrite(TABLES, 'ludy_projects', 'portal_task', ['sort_order', 'updated_at'])],
  target: (input) => ({ type: 'projects.portal_link', id: input.portalLinkId }),
  handler: async (ctx, input): Promise<ProjectPortalTaskReorderResult> => {
    const userId = userOf(ctx.actor);
    const link = await loadPortalLink(ctx.trx, ctx.orgId, input.portalLinkId, true);
    const project = await loadProject(ctx.trx, ctx.orgId, link.project_id, 'share');
    assertNotArchived(project);
    await assertCanManageLink(
      ctx.trx,
      ctx.orgId,
      ctx.role,
      project,
      userId,
      link.created_by,
      'sắp xếp công việc của liên kết',
    );
    if (link.revoked_at !== null) {
      throw new DomainError('PORTAL_LINK_REVOKED', 409, 'Liên kết cổng khách hàng đã bị thu hồi');
    }

    const uniqueIds = new Set(input.portalTaskIds);
    if (uniqueIds.size !== input.portalTaskIds.length) {
      throw new DomainError('PORTAL_TASK_REORDER_INVALID', 422, 'Danh sách công việc sắp xếp không hợp lệ');
    }

    const existingRows = await ctx.trx
      .selectFrom('ludy_projects.portal_task')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('portal_link_id', '=', link.id)
      .forUpdate()
      .execute();

    if (
      existingRows.length !== input.portalTaskIds.length ||
      existingRows.some((r) => !uniqueIds.has(r.id))
    ) {
      throw new DomainError('PORTAL_TASK_REORDER_INVALID', 422, 'Danh sách công việc phải khớp toàn bộ danh sách hiện tại');
    }

    await sql`
      UPDATE ludy_projects.portal_task pt
         SET sort_order = (v.ord_1 - 1)::integer,
             updated_at = ${ctx.now}
        FROM pg_catalog.unnest(${input.portalTaskIds}::uuid[]) WITH ORDINALITY AS v(id, ord_1)
       WHERE pt.org_id = ${ctx.orgId}::uuid
         AND pt.portal_link_id = ${link.id}::uuid
         AND pt.id = v.id
    `.execute(ctx.trx);

    const tasksByLink = await loadPortalTasksForLinks(ctx.trx, ctx.orgId, [link.id]);
    ctx.audit({
      projectId: project.id,
      portalLinkId: link.id,
      count: input.portalTaskIds.length,
    });

    return {
      portalLinkId: link.id,
      tasks: tasksByLink.get(link.id) ?? [],
    };
  },
});

export const projectPortalCommands = [
  projectPortalLinkCreate,
  projectPortalLinkUpdate,
  projectPortalLinkRotate,
  projectPortalLinkRevoke,
  projectPortalTaskAdd,
  projectPortalTaskUpdate,
  projectPortalTaskRemove,
  projectPortalTaskReorder,
] as const;

export const projectPortalQueries = [projectPortalLinkList] as const;
