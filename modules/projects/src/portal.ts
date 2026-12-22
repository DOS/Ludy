// SPDX-License-Identifier: AGPL-3.0-only
// Projects Client Portals Slice 1 commands and queries (Refs #5893, parent #2603, ADR-0062).
// Every state change runs through Runtime.execute() in ludy_tenant context so #285 agent_write_guard,
// #2604 project_visibility, and task le_scope hold on every read and write.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  PROJECT_COMMS_MESSAGE_BODY_MAX,
  PROJECT_COMMS_THREAD_TITLE_MAX,
  PROJECT_PORTAL_EXPIRY_DAYS_MAX,
  PROJECT_PORTAL_EXPIRY_DAYS_MIN,
  PROJECT_PORTAL_FEEDBACK_TASK_TITLE_MAX,
  PROJECT_PORTAL_LINKS_MAX,
  PROJECT_PORTAL_TASKS_MAX,
  PROJECT_PORTAL_UPDATES_MAX,
  auditValue,
  formatProjectTaskKey,
  tableWrite,
  zId,
  zProjectPortalFeedbackConvertToTaskInput,
  zProjectPortalFeedbackListInput,
  zProjectPortalFeedbackReopenInput,
  zProjectPortalFeedbackReplyInput,
  zProjectPortalFeedbackResolveInput,
  zProjectPortalFeedbackShareToCommsInput,
  zProjectPortalLinkCreateInput,
  zProjectPortalLinkListInput,
  zProjectPortalLinkRevokeInput,
  zProjectPortalLinkRotateInput,
  zProjectPortalLinkUpdateInput,
  zProjectPortalTaskAddInput,
  zProjectPortalTaskRemoveInput,
  zProjectPortalTaskReorderInput,
  zProjectPortalTaskUpdateInput,
  zProjectPortalUpdateDeleteInput,
  zProjectPortalUpdatePublishInput,
  zProjectPortalUpdateSaveDraftInput,
  type ProjectBudgetStatus,
  type ProjectPortalApprovalSummary,
  type ProjectPortalBrand,
  type ProjectPortalFeedbackConvertToTaskResult,
  type ProjectPortalFeedbackItem,
  type ProjectPortalFeedbackListResult,
  type ProjectPortalFeedbackReplyResult,
  type ProjectPortalFeedbackResolutionResult,
  type ProjectPortalFeedbackResolutionStatus,
  type ProjectPortalFeedbackShareToCommsResult,
  type ProjectPortalFeedbackVerdict,
  type ProjectPortalLinkItem,
  type ProjectPortalLinkListResult,
  type ProjectPortalLinkMutateResult,
  type ProjectPortalLinkState,
  type ProjectPortalTaskItem,
  type ProjectPortalTaskMutateResult,
  type ProjectPortalTaskRemoveResult,
  type ProjectPortalTaskReorderResult,
  type ProjectPortalUpdateDeleteResult,
  type ProjectPortalUpdateItem,
  type ProjectPortalUpdateMutateResult,
  type ProjectPortalUpdateStatus,
  type ProjectTaskPriority,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';
import { loadProjectColumns, resolveTaskColumnId } from './columns.ts';
import { ensureDefaultChannel, upsertReadCursor } from './comms.ts';
import { allocateProjectTaskNumber } from './github.ts';
import { projectsManifest } from './manifest.ts';
import {
  projectPortalDocRequestCommands,
  projectPortalDocRequestQueries,
} from './portal-doc-requests.ts';
import {
  projectPortalCsatCommands,
  projectPortalCsatQueries,
} from './portal-csat.ts';
import { projectPortalDocReminderQueries } from './portal-doc-reminder.ts';
import { loadProjectsAiMeta } from './roadmap.ts';
import { sealEphemeralOtpCode } from './roadmap-mail.ts';

import {
  READERS,
  WRITERS,
  assertNotArchived,
  canManageProject,
  canWriteProject,
  descriptionOf,
  loadProject,
  loadProjectBudgetSummary,
  memberProfilesMap,
  taskNotFound,
  userOf,
  type ProjectRow,
  type Trx,
} from './shared.ts';

type PortalTaskStatus = NonNullable<ProjectPortalTaskItem['taskStatus']>;
const PORTAL_OTP_TTL_MS = 10 * 60_000;

const TABLES = projectsManifest.tables;
const PORTAL_LINK_COLS = TABLES.ludy_projects.portal_link;
const PORTAL_TASK_COLS = TABLES.ludy_projects.portal_task;
const PORTAL_FEEDBACK_COLS = TABLES.ludy_projects.portal_feedback;
const PORTAL_UPDATE_COLS = TABLES.ludy_projects.portal_update;
// The text a portal update draft keeps when its source meeting goes (set by the Meetings module's meeting-copies definer, #7196).
const PORTAL_UPDATE_CLEARED_MARK = '[đã xóa]';

const portalLinkNotFound = () =>
  new DomainError('PORTAL_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết cổng khách hàng');
const portalTaskNotFound = () =>
  new DomainError('PORTAL_TASK_NOT_FOUND', 404, 'Không tìm thấy công việc trong cổng khách hàng');
const portalFeedbackNotFound = () =>
  new DomainError('PORTAL_FEEDBACK_NOT_FOUND', 404, 'Không tìm thấy phản hồi khách hàng');
const portalUpdateNotFound = () =>
  new DomainError('PORTAL_UPDATE_NOT_FOUND', 404, 'Không tìm thấy cập nhật cổng khách hàng');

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
  brand_name: string | null;
  brand_accent: string | null;
  brand_logo: string | null;
  hide_brand_footer: boolean;
  wiki_notebook_id: string | null;
  show_payment_strip: boolean;
  payment_bank_account_id: string | null;
  show_retainer_statement: boolean;
  allow_handover_csat: boolean;
  show_warranty_card: boolean;
  allow_defect_intake: boolean;
  allowed_emails: string[] | null;
  allow_client_feedback: boolean;
  show_due_date: boolean;
  expires_at: Date | string;
  revoked_at: Date | string | null;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
}

const PORTAL_LINK_SELECT = [
  'id',
  'project_id',
  'label',
  'brand_name',
  'brand_accent',
  'brand_logo',
  'hide_brand_footer',
  'wiki_notebook_id',
  'show_payment_strip',
  'payment_bank_account_id',
  'show_retainer_statement',
  'allow_handover_csat',
  'show_warranty_card',
  'allow_defect_intake',
  'allowed_emails',
  'allow_client_feedback',
  'show_due_date',
  'expires_at',
  'revoked_at',
  'created_by',
  'created_at',
  'updated_at',
] as const;

async function assertPortalWikiNotebookValid(
  ctx: Pick<CommandContext, 'actor' | 'role' | 'trx' | 'query'>,
  notebookId: string,
): Promise<void> {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên mới đính kèm được sổ tay Wiki vào cổng khách hàng');
  }
  const res = await ctx.query('notes.notebook.list', {});
  if (res.status === 'not_installed') {
    throw new DomainError(
      'PORTAL_WIKI_NOTES_UNAVAILABLE',
      422,
      'Ứng dụng Ghi chú chưa được bật cho tổ chức này',
    );
  }
  const notebooks =
    (res.value as { notebooks?: ReadonlyArray<{ id?: string; visibility?: string; authorUserId?: string }> } | null)
      ?.notebooks ?? [];
  const matched = notebooks.find((nb) => nb.id === notebookId && nb.visibility === 'org');
  if (!matched) {
    throw new DomainError(
      'PORTAL_WIKI_NOTEBOOK_INVALID',
      422,
      'Chỉ có thể đính kèm sổ tay dùng chung với tổ chức làm tài liệu hướng dẫn trên cổng khách hàng',
    );
  }
  const { rows: scopeRows } = await sql<{ whole: boolean }>`
    SELECT ('*' = ANY ((ludy_kernel.ctx_le_scope())::text[])) AS whole`.execute(ctx.trx);
  const wholeOrg = scopeRows[0]?.whole === true;
  const isAuthor = matched.authorUserId === ctx.actor.userId;
  const isManager = ctx.role === 'owner' || ctx.role === 'admin';
  if (!wholeOrg || (!isAuthor && !isManager)) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ tác giả sổ tay hoặc quản trị viên toàn tổ chức mới đính kèm sổ tay Wiki vào cổng khách hàng',
    );
  }
}

async function assertPortalPaymentBankValid(
  ctx: Pick<CommandContext, 'actor' | 'role' | 'orgId' | 'trx' | 'query'>,
  bankAccountId: string,
  linkCreatorUserId?: string,
): Promise<void> {
  if (ctx.actor.type !== 'user' || (ctx.role !== 'owner' && ctx.role !== 'admin')) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên mới được bật thanh toán và chọn tài khoản ngân hàng trên cổng khách hàng',
    );
  }
  const res = await ctx.query('finance.bank_account_number.list', {});
  if (res.status === 'not_installed') {
    throw new DomainError(
      'PORTAL_PAYMENT_FINANCE_UNAVAILABLE',
      422,
      'Ứng dụng Tài chính chưa được bật cho tổ chức này',
    );
  }
  const banks = Array.isArray(res.value)
    ? (res.value as ReadonlyArray<{ id?: unknown; legalEntityId?: unknown }>)
    : [];
  const matched = banks.find((b) => b.id === bankAccountId);
  if (!matched) {
    throw new DomainError(
      'PORTAL_PAYMENT_BANK_INVALID',
      422,
      'Tài khoản ngân hàng đã chọn không tồn tại hoặc nằm ngoài phạm vi pháp nhân của bạn',
    );
  }
  if (
    linkCreatorUserId &&
    linkCreatorUserId !== ctx.actor.userId &&
    typeof matched.legalEntityId === 'string'
  ) {
    const { rows } = await sql<{ allowed: boolean }>`
      SELECT (
        EXISTS (
          SELECT 1
          FROM ludy_kernel.tenant_member tm
          WHERE tm.org_id = ${ctx.orgId}::uuid
            AND tm.user_id = ${linkCreatorUserId}::uuid
            AND tm.role IN ('owner', 'admin')
        )
        OR NOT EXISTS (
          SELECT 1
          FROM ludy_kernel.role_assignment ra
          WHERE ra.org_id = ${ctx.orgId}::uuid
            AND ra.user_id = ${linkCreatorUserId}::uuid
        )
        OR EXISTS (
          SELECT 1
          FROM ludy_kernel.role_assignment ra
          WHERE ra.org_id = ${ctx.orgId}::uuid
            AND ra.user_id = ${linkCreatorUserId}::uuid
            AND (ra.legal_entity_id IS NULL OR ra.legal_entity_id = ${matched.legalEntityId}::uuid)
        )
      ) AS allowed`.execute(ctx.trx);
    if (rows[0]?.allowed !== true) {
      throw new DomainError(
        'PORTAL_PAYMENT_BANK_INVALID',
        422,
        'Tài khoản ngân hàng nằm ngoài phạm vi pháp nhân của người tạo liên kết cổng khách hàng',
      );
    }
  }
}

function projectPortalBrand(
  row: Pick<PortalLinkRow, 'brand_name' | 'brand_accent' | 'brand_logo' | 'hide_brand_footer'>,
): ProjectPortalBrand | null {
  if (
    row.brand_name === null &&
    row.brand_logo === null &&
    row.brand_accent === null &&
    row.hide_brand_footer !== true
  ) {
    return null;
  }
  return {
    name: row.brand_name,
    logo: row.brand_logo,
    accent: row.brand_accent,
    hideCrove: Boolean(row.hide_brand_footer),
  };
}

function computePortalApprovalSummary(
  tasks: readonly ProjectPortalTaskItem[],
  feedback: readonly ProjectPortalFeedbackItem[],
): ProjectPortalApprovalSummary {
  // Feedback is ordered newest-first (created_at DESC, id DESC), so the first decision verdict per task is the latest.
  const latestDecisionByTask = new Map<string, ProjectPortalFeedbackItem>();
  for (const fb of feedback) {
    if (fb.portalTaskId === null) continue;
    if (fb.verdict !== 'approved' && fb.verdict !== 'changes_requested') continue;
    if (!latestDecisionByTask.has(fb.portalTaskId)) {
      latestDecisionByTask.set(fb.portalTaskId, fb);
    }
  }
  let total = 0;
  let approved = 0;
  let changesRequested = 0;
  let pending = 0;
  for (const task of tasks) {
    if (!task.approvalRequired) continue;
    total += 1;
    const latest = latestDecisionByTask.get(task.id);
    if (!latest) {
      pending += 1;
    } else if (latest.verdict === 'approved') {
      approved += 1;
    } else if (latest.resolutionStatus === 'resolved') {
      pending += 1;
    } else {
      changesRequested += 1;
    }
  }
  return { total, approved, changesRequested, pending };
}

// Whether the meeting a draft was made from is still there to the caller (#7203, #7286): through the Meetings module's own query, as the caller, so a deleted meeting, an expired one, one of another organization and a private
// meeting of another member all answer the same (MEETING_NOT_FOUND, with no way to tell them apart), and the Meetings app being off answers not_installed. Any other error is the caller's to see.
async function sourceMeetingThere(ctx: Pick<CommandContext, 'query'>, meetingId: string): Promise<boolean> {
  return ctx.query('meetings.meeting.get', { meetingId }).then(
    (meeting) => meeting.status === 'ok',
    (error: unknown) => {
      if (error instanceof DomainError && error.code === 'MEETING_NOT_FOUND') return false;
      throw error;
    },
  );
}

async function loadPortalLink(trx: Trx, orgId: string, portalLinkId: string, lock = false): Promise<PortalLinkRow> {
  let q = trx
    .selectFrom('ludy_projects.portal_link')
    .select(PORTAL_LINK_SELECT)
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
    approval_required: boolean;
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
      pt.approval_required,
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
      approvalRequired: Boolean(r.approval_required),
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

interface PortalFeedbackJoinedRow {
  id: string;
  portal_link_id: string;
  project_id: string;
  portal_task_id: string | null;
  verdict: ProjectPortalFeedbackVerdict;
  author_name: string;
  body: string | null;
  tainted: boolean;
  reply_body: string | null;
  replied_by: string | null;
  replied_at: Date | string | null;
  reply_count: number;
  reply_updated_at: Date | string | null;
  resolution_status: ProjectPortalFeedbackResolutionStatus;
  resolved_by: string | null;
  resolved_at: Date | string | null;
  resolution_note: string | null;
  linked_task_id: string | null;
  linked_task_number: number | null;
  visible_linked_task_id: string | null;
  task_key_prefix: string | null;
  created_at: Date | string;
}

function mapPortalFeedbackRow(
  r: PortalFeedbackJoinedRow,
  profiles: ReadonlyMap<string, { displayName: string | null; email: string | null }>,
): ProjectPortalFeedbackItem {
  const replierProf = r.replied_by ? profiles.get(r.replied_by) : undefined;
  const resolverProf = r.resolved_by ? profiles.get(r.resolved_by) : undefined;
  return {
    id: r.id,
    portalLinkId: r.portal_link_id,
    projectId: r.project_id,
    portalTaskId: r.portal_task_id,
    verdict: r.verdict,
    authorName: r.author_name,
    body: r.body,
    tainted: Boolean(r.tainted),
    replyBody: r.reply_body,
    repliedBy: r.replied_by,
    repliedByName: replierProf?.displayName ?? replierProf?.email ?? null,
    repliedAt: r.replied_at ? toIso(r.replied_at) : null,
    replyCount: Number(r.reply_count ?? 0),
    replyUpdatedAt: r.reply_updated_at ? toIso(r.reply_updated_at) : null,
    resolutionStatus: r.resolution_status,
    resolvedBy: r.resolved_by,
    resolvedByName: resolverProf?.displayName ?? resolverProf?.email ?? null,
    resolvedAt: r.resolved_at ? toIso(r.resolved_at) : null,
    resolutionNote: r.resolution_note,
    linkedTaskId: r.visible_linked_task_id,
    linkedTaskKey:
      r.visible_linked_task_id !== null ? formatProjectTaskKey(r.task_key_prefix, r.linked_task_number) : null,
    createdAt: toIso(r.created_at),
  };
}

async function loadPortalFeedbackForLinks(
  trx: Trx,
  orgId: string,
  portalLinkIds: readonly string[],
): Promise<Map<string, ProjectPortalFeedbackItem[]>> {
  const byLink = new Map<string, ProjectPortalFeedbackItem[]>();
  if (portalLinkIds.length === 0) return byLink;

  const { rows } = await sql<PortalFeedbackJoinedRow>`
    SELECT
      pf.id,
      pf.portal_link_id,
      pf.project_id,
      pf.portal_task_id,
      pf.verdict,
      pf.author_name,
      pf.body,
      pf.tainted,
      pf.reply_body,
      pf.replied_by,
      pf.replied_at,
      pf.reply_count,
      pf.reply_updated_at,
      pf.resolution_status,
      pf.resolved_by,
      pf.resolved_at,
      pf.resolution_note,
      pf.linked_task_id,
      lpt.task_number AS linked_task_number,
      lt.id AS visible_linked_task_id,
      gpb.task_key_prefix,
      pf.created_at
    FROM ludy_projects.portal_feedback pf
    LEFT JOIN ludy_projects.project_task lpt
      ON lpt.org_id = pf.org_id
     AND lpt.project_id = pf.project_id
     AND lpt.task_id = pf.linked_task_id
    LEFT JOIN ludy_kernel.task lt
      ON lt.org_id = pf.org_id
     AND lt.id = pf.linked_task_id
    LEFT JOIN ludy_projects.github_project_binding gpb
      ON gpb.org_id = pf.org_id
     AND gpb.project_id = pf.project_id
     AND gpb.github_enabled = true
    WHERE pf.org_id = ${orgId}::uuid
      AND pf.portal_link_id = ANY(${portalLinkIds}::uuid[])
    ORDER BY pf.created_at DESC, pf.id DESC`.execute(trx);

  const memberIds = [
    ...new Set(
      rows.flatMap((r) => [r.replied_by, r.resolved_by]).filter((id): id is string => id !== null),
    ),
  ];
  const profiles = await memberProfilesMap(trx, memberIds);

  for (const r of rows) {
    const list = byLink.get(r.portal_link_id) ?? [];
    list.push(mapPortalFeedbackRow(r, profiles));
    byLink.set(r.portal_link_id, list);
  }
  return byLink;
}

async function loadPortalFeedbackById(
  trx: Trx,
  orgId: string,
  feedbackId: string,
): Promise<ProjectPortalFeedbackItem> {
  const { rows } = await sql<PortalFeedbackJoinedRow>`
    SELECT
      pf.id,
      pf.portal_link_id,
      pf.project_id,
      pf.portal_task_id,
      pf.verdict,
      pf.author_name,
      pf.body,
      pf.tainted,
      pf.reply_body,
      pf.replied_by,
      pf.replied_at,
      pf.reply_count,
      pf.reply_updated_at,
      pf.resolution_status,
      pf.resolved_by,
      pf.resolved_at,
      pf.resolution_note,
      pf.linked_task_id,
      lpt.task_number AS linked_task_number,
      lt.id AS visible_linked_task_id,
      gpb.task_key_prefix,
      pf.created_at
    FROM ludy_projects.portal_feedback pf
    LEFT JOIN ludy_projects.project_task lpt
      ON lpt.org_id = pf.org_id
     AND lpt.project_id = pf.project_id
     AND lpt.task_id = pf.linked_task_id
    LEFT JOIN ludy_kernel.task lt
      ON lt.org_id = pf.org_id
     AND lt.id = pf.linked_task_id
    LEFT JOIN ludy_projects.github_project_binding gpb
      ON gpb.org_id = pf.org_id
     AND gpb.project_id = pf.project_id
     AND gpb.github_enabled = true
    WHERE pf.org_id = ${orgId}::uuid
      AND pf.id = ${feedbackId}::uuid
    LIMIT 1`.execute(trx);
  const row = rows[0];
  if (!row) throw portalFeedbackNotFound();
  const memberIds = [row.replied_by, row.resolved_by].filter((id): id is string => id !== null);
  const profiles = await memberProfilesMap(trx, memberIds);
  return mapPortalFeedbackRow(row, profiles);
}

async function loadPortalUpdatesForLinks(
  trx: Trx,
  orgId: string,
  portalLinkIds: readonly string[],
): Promise<Map<string, ProjectPortalUpdateItem[]>> {
  const byLink = new Map<string, ProjectPortalUpdateItem[]>();
  if (portalLinkIds.length === 0) return byLink;

  const { rows } = await sql<{
    id: string;
    portal_link_id: string;
    project_id: string;
    title: string;
    body_md: string;
    status: ProjectPortalUpdateStatus;
    ai_assisted: boolean;
    published_at: Date | string | null;
    published_by: string | null;
    created_by: string;
    created_at: Date | string;
    updated_at: Date | string;
  }>`
    SELECT
      id,
      portal_link_id,
      project_id,
      title,
      body_md,
      status,
      ai_assisted,
      published_at,
      published_by,
      created_by,
      created_at,
      updated_at
    FROM ludy_projects.portal_update
    WHERE org_id = ${orgId}::uuid
      AND portal_link_id = ANY(${portalLinkIds}::uuid[])
    ORDER BY (status = 'draft') DESC, published_at DESC NULLS LAST, created_at DESC, id DESC`.execute(trx);

  const publisherIds = [...new Set(rows.map((r) => r.published_by).filter((id): id is string => id !== null))];
  const profiles = await memberProfilesMap(trx, publisherIds);

  for (const r of rows) {
    const prof = r.published_by ? profiles.get(r.published_by) : undefined;
    const list = byLink.get(r.portal_link_id) ?? [];
    list.push({
      id: r.id,
      portalLinkId: r.portal_link_id,
      projectId: r.project_id,
      title: r.title,
      bodyMd: r.body_md,
      status: r.status,
      aiAssisted: Boolean(r.ai_assisted),
      publishedAt: r.published_at ? toIso(r.published_at) : null,
      publishedBy: r.published_by,
      publishedByName: prof?.displayName ?? prof?.email ?? null,
      createdBy: r.created_by,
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
  feedback: ProjectPortalFeedbackItem[],
  updates: ProjectPortalUpdateItem[],
  createdByName: string | null,
  canManage: boolean,
  now: Date,
): ProjectPortalLinkItem {
  return {
    id: row.id,
    projectId: row.project_id,
    label: row.label,
    brand: projectPortalBrand(row),
    wikiNotebookId: row.wiki_notebook_id,
    showPaymentStrip: Boolean(row.show_payment_strip),
    paymentBankAccountId: row.payment_bank_account_id,
    showRetainerStatement: Boolean(row.show_retainer_statement),
    allowHandoverCsat: Boolean(row.allow_handover_csat),
    showWarrantyCard: Boolean(row.show_warranty_card),
    allowDefectIntake: Boolean(row.allow_defect_intake),
    allowedEmails: row.allowed_emails,
    allowClientFeedback: row.allow_client_feedback,
    showDueDate: row.show_due_date,
    state: linkState(row.revoked_at, row.expires_at, now),
    expiresAt: toIso(row.expires_at),
    revokedAt: row.revoked_at ? toIso(row.revoked_at) : null,
    createdBy: row.created_by,
    createdByName,
    canManage,
    approvalSummary: computePortalApprovalSummary(tasks, feedback),
    tasks,
    feedback,
    updates,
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
      .select(PORTAL_LINK_SELECT)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .orderBy(sql`revoked_at IS NULL`, 'desc')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(100)
      .execute();

    const creatorIds = rows.map((r) => r.created_by);
    const linkIds = rows.map((r) => r.id);
    const [profiles, tasksByLink, feedbackByLink, updatesByLink, hasMembership] = await Promise.all([
      memberProfilesMap(ctx.trx, creatorIds),
      loadPortalTasksForLinks(ctx.trx, ctx.orgId, linkIds),
      loadPortalFeedbackForLinks(ctx.trx, ctx.orgId, linkIds),
      loadPortalUpdatesForLinks(ctx.trx, ctx.orgId, linkIds),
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
        feedbackByLink.get(r.id) ?? [],
        updatesByLink.get(r.id) ?? [],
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
      'brand_name',
      'brand_accent',
      'brand_logo',
      'hide_brand_footer',
      'wiki_notebook_id',
      'show_payment_strip',
      'payment_bank_account_id',
      'show_retainer_statement',
      'allow_handover_csat',
      'show_warranty_card',
      'allow_defect_intake',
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
    const brandName = input.brandName ? input.brandName.trim() : null;
    const brandAccent = input.brandAccent ? input.brandAccent.trim() : null;
    const brandLogo = input.brandLogo ?? null;
    const hideBrandFooter = Boolean(input.hideBrandFooter);
    const wikiNotebookId = input.wikiNotebookId ?? null;
    if (wikiNotebookId !== null) {
      await assertPortalWikiNotebookValid(ctx, wikiNotebookId);
    }
    const showPaymentStrip = Boolean(input.showPaymentStrip);
    const paymentBankAccountId = input.paymentBankAccountId ?? null;
    const showRetainerStatement = Boolean(input.showRetainerStatement);
    const allowHandoverCsat = Boolean(input.allowHandoverCsat);
    const showWarrantyCard = Boolean(input.showWarrantyCard);
    const allowDefectIntake = Boolean(input.allowDefectIntake);

    if (showPaymentStrip || paymentBankAccountId !== null) {
      if (ctx.actor.type !== 'user' || (ctx.role !== 'owner' && ctx.role !== 'admin')) {
        throw new DomainError(
          'FORBIDDEN',
          403,
          'Chỉ chủ sở hữu hoặc quản trị viên mới được bật thanh toán và chọn tài khoản ngân hàng trên cổng khách hàng',
        );
      }
      if (paymentBankAccountId !== null) {
        await assertPortalPaymentBankValid(ctx, paymentBankAccountId);
      }
    }
    if (
      (showRetainerStatement || allowHandoverCsat || showWarrantyCard || allowDefectIntake) &&
      !canManageProject(ctx.role, userId, project.owner_user_id)
    ) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ người phụ trách dự án, quản trị viên hoặc chủ sở hữu mới được bật bảng giờ gói định kỳ, đánh giá bàn giao hoặc bảo hành trên cổng khách hàng',
      );
    }
    if (allowDefectIntake && project.visibility === 'private') {
      throw new DomainError(
        'PORTAL_DEFECT_PRIVATE_PROJECT_FORBIDDEN',
        422,
        'Không thể bật tiếp nhận yêu cầu bảo hành công khai cho dự án riêng tư',
      );
    }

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
        brand_name: brandName,
        brand_accent: brandAccent,
        brand_logo: brandLogo,
        hide_brand_footer: hideBrandFooter,
        wiki_notebook_id: wikiNotebookId,
        show_payment_strip: showPaymentStrip,
        payment_bank_account_id: paymentBankAccountId,
        show_retainer_statement: showRetainerStatement,
        allow_handover_csat: allowHandoverCsat,
        show_warranty_card: showWarrantyCard,
        allow_defect_intake: allowDefectIntake,
      })
      .returning(PORTAL_LINK_SELECT)
      .executeTakeFirstOrThrow();

    const profiles = await memberProfilesMap(ctx.trx, [userId]);
    const prof = profiles.get(userId);
    const createdByName = prof?.displayName ?? prof?.email ?? null;

    ctx.audit({
      projectId: project.id,
      portalLinkId: inserted.id,
      label: auditValue(PORTAL_LINK_COLS, 'label', inserted.label),
      brandName: auditValue(PORTAL_LINK_COLS, 'brand_name', inserted.brand_name),
      brandAccent: inserted.brand_accent,
      hasBrandLogo: inserted.brand_logo !== null,
      hideBrandFooter: inserted.hide_brand_footer,
      hasWikiGuide: inserted.wiki_notebook_id !== null,
      showPaymentStrip: inserted.show_payment_strip,
      hasPaymentBankAccount: inserted.payment_bank_account_id !== null,
      showRetainerStatement: inserted.show_retainer_statement,
      allowHandoverCsat: inserted.allow_handover_csat,
      showWarrantyCard: inserted.show_warranty_card,
      allowDefectIntake: inserted.allow_defect_intake,
      showDueDate: inserted.show_due_date,
      allowClientFeedback: inserted.allow_client_feedback,
      allowedEmailsCount: allowedEmails?.length ?? 0,
      expiresAt: toIso(inserted.expires_at),
    });
    await ctx.activity('projects.project', project.id, 'projects.portal_link_created', 'Đã tạo liên kết cổng khách hàng');

    return {
      link: mapPortalLink(inserted, [], [], [], createdByName, true, ctx.now),
    };
  },
});

async function hydratePortalLink(
  trx: Trx,
  orgId: string,
  row: PortalLinkRow,
  canManage: boolean,
  now: Date,
): Promise<ProjectPortalLinkItem> {
  const [profiles, tasksByLink, feedbackByLink, updatesByLink] = await Promise.all([
    memberProfilesMap(trx, [row.created_by]),
    loadPortalTasksForLinks(trx, orgId, [row.id]),
    loadPortalFeedbackForLinks(trx, orgId, [row.id]),
    loadPortalUpdatesForLinks(trx, orgId, [row.id]),
  ]);
  const prof = profiles.get(row.created_by);
  const createdByName = prof?.displayName ?? prof?.email ?? null;
  return mapPortalLink(
    row,
    tasksByLink.get(row.id) ?? [],
    feedbackByLink.get(row.id) ?? [],
    updatesByLink.get(row.id) ?? [],
    createdByName,
    canManage,
    now,
  );
}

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
      'brand_name',
      'brand_accent',
      'brand_logo',
      'hide_brand_footer',
      'wiki_notebook_id',
      'show_payment_strip',
      'payment_bank_account_id',
      'show_retainer_statement',
      'allow_handover_csat',
      'show_warranty_card',
      'allow_defect_intake',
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
    const nextBrandName =
      input.brandName === undefined
        ? existing.brand_name
        : input.brandName === null
          ? null
          : input.brandName.trim();
    const nextBrandAccent =
      input.brandAccent === undefined
        ? existing.brand_accent
        : input.brandAccent === null
          ? null
          : input.brandAccent.trim();
    const nextBrandLogo = input.brandLogo === undefined ? existing.brand_logo : input.brandLogo;
    const nextHideBrandFooter =
      input.hideBrandFooter !== undefined ? input.hideBrandFooter : existing.hide_brand_footer;
    const nextWikiNotebookId =
      input.wikiNotebookId === undefined ? existing.wiki_notebook_id : input.wikiNotebookId;
    if (input.wikiNotebookId !== undefined && nextWikiNotebookId !== null) {
      await assertPortalWikiNotebookValid(ctx, nextWikiNotebookId);
    }

    const nextShowPaymentStrip =
      input.showPaymentStrip !== undefined ? input.showPaymentStrip : existing.show_payment_strip;
    const nextPaymentBankAccountId =
      input.paymentBankAccountId === undefined ? existing.payment_bank_account_id : input.paymentBankAccountId;
    const nextShowRetainerStatement =
      input.showRetainerStatement !== undefined
        ? input.showRetainerStatement
        : existing.show_retainer_statement;
    const nextAllowHandoverCsat =
      input.allowHandoverCsat !== undefined ? input.allowHandoverCsat : existing.allow_handover_csat;
    const nextShowWarrantyCard =
      input.showWarrantyCard !== undefined ? input.showWarrantyCard : existing.show_warranty_card;
    const nextAllowDefectIntake =
      input.allowDefectIntake !== undefined ? input.allowDefectIntake : existing.allow_defect_intake;

    const changingPaymentConfig =
      nextShowPaymentStrip !== existing.show_payment_strip ||
      nextPaymentBankAccountId !== existing.payment_bank_account_id;
    const changingAccessOnPaymentLink =
      (existing.show_payment_strip || nextShowPaymentStrip) &&
      (input.allowedEmails !== undefined || input.expiresInDays !== undefined);
    if (changingPaymentConfig || changingAccessOnPaymentLink) {
      if (ctx.actor.type !== 'user' || (ctx.role !== 'owner' && ctx.role !== 'admin')) {
        throw new DomainError(
          'FORBIDDEN',
          403,
          'Chỉ chủ sở hữu hoặc quản trị viên mới được cấu hình thanh toán hoặc phạm vi truy cập trên liên kết có hiển thị thanh toán',
        );
      }
    }
    if (
      nextPaymentBankAccountId !== null &&
      (nextPaymentBankAccountId !== existing.payment_bank_account_id ||
        (!existing.show_payment_strip && nextShowPaymentStrip))
    ) {
      await assertPortalPaymentBankValid(ctx, nextPaymentBankAccountId, existing.created_by);
    }

    const changingRetainerCsatOrWarranty =
      nextShowRetainerStatement !== existing.show_retainer_statement ||
      nextAllowHandoverCsat !== existing.allow_handover_csat ||
      nextShowWarrantyCard !== existing.show_warranty_card ||
      nextAllowDefectIntake !== existing.allow_defect_intake;
    const changingAccessOnWarrantyLink =
      (existing.show_warranty_card ||
        nextShowWarrantyCard ||
        existing.allow_defect_intake ||
        nextAllowDefectIntake) &&
      (input.allowedEmails !== undefined || input.expiresInDays !== undefined);
    if (
      (changingRetainerCsatOrWarranty || changingAccessOnWarrantyLink) &&
      !canManageProject(ctx.role, userId, project.owner_user_id)
    ) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ người phụ trách dự án, quản trị viên hoặc chủ sở hữu mới được thay đổi bảng giờ gói định kỳ, đánh giá bàn giao, bảo hành hoặc phạm vi truy cập trên liên kết có bảo hành',
      );
    }
    if (input.allowDefectIntake === true && project.visibility === 'private') {
      throw new DomainError(
        'PORTAL_DEFECT_PRIVATE_PROJECT_FORBIDDEN',
        422,
        'Không thể bật tiếp nhận yêu cầu bảo hành công khai cho dự án riêng tư',
      );
    }

    const updated = await ctx.trx
      .updateTable('ludy_projects.portal_link')
      .set({
        label: nextLabel,
        allowed_emails: nextAllowedEmails,
        allow_client_feedback: nextAllowClientFeedback,
        show_due_date: nextShowDueDate,
        expires_at: nextExpiresAt,
        brand_name: nextBrandName,
        brand_accent: nextBrandAccent,
        brand_logo: nextBrandLogo,
        hide_brand_footer: nextHideBrandFooter,
        wiki_notebook_id: nextWikiNotebookId,
        show_payment_strip: nextShowPaymentStrip,
        payment_bank_account_id: nextPaymentBankAccountId,
        show_retainer_statement: nextShowRetainerStatement,
        allow_handover_csat: nextAllowHandoverCsat,
        show_warranty_card: nextShowWarrantyCard,
        allow_defect_intake: nextAllowDefectIntake,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning(PORTAL_LINK_SELECT)
      .executeTakeFirstOrThrow();

    ctx.audit({
      projectId: updated.project_id,
      portalLinkId: updated.id,
      label: auditValue(PORTAL_LINK_COLS, 'label', updated.label),
      brandName: auditValue(PORTAL_LINK_COLS, 'brand_name', updated.brand_name),
      brandAccent: updated.brand_accent,
      hasBrandLogo: updated.brand_logo !== null,
      hideBrandFooter: updated.hide_brand_footer,
      hasWikiGuide: updated.wiki_notebook_id !== null,
      showPaymentStrip: updated.show_payment_strip,
      hasPaymentBankAccount: updated.payment_bank_account_id !== null,
      showRetainerStatement: updated.show_retainer_statement,
      allowHandoverCsat: updated.allow_handover_csat,
      showWarrantyCard: updated.show_warranty_card,
      allowDefectIntake: updated.allow_defect_intake,
      showDueDate: updated.show_due_date,
      allowClientFeedback: updated.allow_client_feedback,
      allowedEmailsCount: updated.allowed_emails?.length ?? 0,
      expiresAt: toIso(updated.expires_at),
    });

    return {
      link: await hydratePortalLink(ctx.trx, ctx.orgId, updated, true, ctx.now),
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
    if (existing.show_payment_strip && (ctx.actor.type !== 'user' || (ctx.role !== 'owner' && ctx.role !== 'admin'))) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ chủ sở hữu hoặc quản trị viên mới được xoay vòng mã của liên kết đang bật thông tin thanh toán',
      );
    }
    if (
      (existing.show_warranty_card || existing.allow_defect_intake) &&
      !canManageProject(ctx.role, userId, project.owner_user_id)
    ) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ người phụ trách dự án, quản trị viên hoặc chủ sở hữu mới được xoay vòng mã của liên kết đang bật bảo hành hoặc tiếp nhận lỗi',
      );
    }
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
      .returning(PORTAL_LINK_SELECT)
      .executeTakeFirstOrThrow();

    ctx.audit({
      projectId: updated.project_id,
      portalLinkId: updated.id,
      rotated: true,
      expiresAt: toIso(updated.expires_at),
    });
    await ctx.activity('projects.project', updated.project_id, 'projects.portal_link_rotated', 'Đã đổi mã liên kết cổng khách hàng');

    return {
      link: await hydratePortalLink(ctx.trx, ctx.orgId, updated, true, ctx.now),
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
            .returning(PORTAL_LINK_SELECT)
            .executeTakeFirstOrThrow();

    ctx.audit({
      projectId: updated.project_id,
      portalLinkId: updated.id,
      revoked: true,
    });
    if (existing.revoked_at === null) {
      await ctx.activity('projects.project', updated.project_id, 'projects.portal_link_revoked', 'Đã thu hồi liên kết cổng khách hàng');
    }

    return {
      link: await hydratePortalLink(ctx.trx, ctx.orgId, updated, true, ctx.now),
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
      'approval_required',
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
        approval_required: input.approvalRequired,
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
        'approval_required',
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
      approvalRequired: inserted.approval_required,
    });

    return {
      portalTask: {
        id: inserted.id,
        portalLinkId: inserted.portal_link_id,
        projectId: inserted.project_id,
        taskId: inserted.task_id,
        clientTitle: inserted.client_title,
        clientSummary: inserted.client_summary,
        approvalRequired: Boolean(inserted.approval_required),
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
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'portal_task', [
      'client_title',
      'client_summary',
      'approval_required',
      'updated_at',
    ]),
  ],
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
      .select([
        'id',
        'portal_link_id',
        'project_id',
        'task_id',
        'client_title',
        'client_summary',
        'approval_required',
        'sort_order',
        'added_by',
        'created_at',
        'updated_at',
      ])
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
    const nextApprovalRequired =
      input.approvalRequired !== undefined ? input.approvalRequired : existing.approval_required;

    const updated = await ctx.trx
      .updateTable('ludy_projects.portal_task')
      .set({
        client_title: nextClientTitle,
        client_summary: nextClientSummary,
        approval_required: nextApprovalRequired,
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
        'approval_required',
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
      approvalRequired: updated.approval_required,
    });

    return {
      portalTask: {
        id: updated.id,
        portalLinkId: updated.portal_link_id,
        projectId: updated.project_id,
        taskId: updated.task_id,
        clientTitle: updated.client_title,
        clientSummary: updated.client_summary,
        approvalRequired: Boolean(updated.approval_required),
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

export interface ProjectPortalStatusDraftBudgetHealth {
  burnPct: string | null;
  hoursBurnPct: string | null;
  budgetHours: string | null;
  hoursUsed: string;
  status: ProjectBudgetStatus;
}

export interface ProjectPortalStatusDraftSource {
  portalLabel: string;
  projectName: string;
  todayVn: string;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  budgetHealth?: ProjectPortalStatusDraftBudgetHealth;
  tasks: Array<{
    id: string;
    title: string;
    summary: string | null;
    status: PortalTaskStatus;
    due: string | null;
    tainted?: boolean;
    clientTitle?: string | null;
    sourceRef?: unknown;
    fromMeeting?: boolean;
  }>;
  feedback: Array<{
    id: string;
    verdict: ProjectPortalFeedbackVerdict;
    authorName: string;
    body: string | null;
    tainted: true;
  }>;
}

export interface ProjectPortalFeedbackDigestSourceItem {
  id: string;
  portalTaskId: string | null;
  taskTitle: string | null;
  verdict: ProjectPortalFeedbackVerdict;
  authorName: string;
  body: string | null;
  replyBody: string | null;
  createdAt: string;
}

export interface ProjectPortalFeedbackDigestSource {
  projectId: string;
  portalLinkId: string | null;
  projectName: string;
  portalLabel: string;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  feedback: ProjectPortalFeedbackDigestSourceItem[];
}

export interface ProjectPortalReplyDraftSource {
  projectId: string;
  portalLinkId: string;
  projectName: string;
  portalLabel: string;
  todayVn: string;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  feedback: {
    id: string;
    verdict: ProjectPortalFeedbackVerdict;
    authorName: string;
    body: string | null;
    tainted: true;
    resolutionStatus: ProjectPortalFeedbackResolutionStatus;
  };
  portalTask: {
    title: string | null;
    summary: string | null;
    status: PortalTaskStatus;
    dueDay: string | null;
  } | null;
  linkedRevisionTaskStatus: PortalTaskStatus | null;
  milestones: Array<{
    name: string;
    status: 'open' | 'completed' | 'archived';
    targetDate: string | null;
    totalTasks: number;
    doneTasks: number;
    progressPct: number;
  }>;
  deliverableFilenames: string[];
  budgetHealth?: ProjectPortalStatusDraftBudgetHealth;
}

export const projectPortalFeedbackList = defineQuery({
  name: 'projects.portal.feedback.list',
  input: zProjectPortalFeedbackListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectPortalFeedbackListResult> => {
    userOf(ctx.actor);
    const link = await loadPortalLink(ctx.trx, ctx.orgId, input.portalLinkId);
    await loadProject(ctx.trx, ctx.orgId, link.project_id);
    const byLink = await loadPortalFeedbackForLinks(ctx.trx, ctx.orgId, [link.id]);
    return {
      portalLinkId: link.id,
      feedback: byLink.get(link.id) ?? [],
    };
  },
});

export const projectPortalFeedbackReply = defineCommand({
  name: 'projects.portal.feedback.reply',
  input: zProjectPortalFeedbackReplyInput,
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'portal_feedback', [
      'reply_body',
      'replied_by',
      'replied_at',
      'reply_count',
      'reply_updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.portal_feedback', id: input.feedbackId }),
  handler: async (ctx, input): Promise<ProjectPortalFeedbackReplyResult> => {
    const userId = userOf(ctx.actor);
    const preview = await ctx.trx
      .selectFrom('ludy_projects.portal_feedback')
      .select(['id', 'portal_link_id', 'project_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.feedbackId)
      .executeTakeFirst();
    if (!preview) throw portalFeedbackNotFound();

    // Lock parent project (FOR SHARE) before child portal_feedback (FOR UPDATE); portal_link is read-only here.
    const project = await loadProject(ctx.trx, ctx.orgId, preview.project_id, 'share');
    assertNotArchived(project);
    const link = await loadPortalLink(ctx.trx, ctx.orgId, preview.portal_link_id, false);
    await assertCanManageLink(ctx.trx, ctx.orgId, ctx.role, project, userId, link.created_by, 'trả lời phản hồi khách hàng');

    const existing = await ctx.trx
      .selectFrom('ludy_projects.portal_feedback')
      .select(['id', 'portal_link_id', 'project_id', 'replied_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', preview.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw portalFeedbackNotFound();

    const replyBody = input.replyBody.trim();
    const updated = await ctx.trx
      .updateTable('ludy_projects.portal_feedback')
      .set({
        reply_body: replyBody,
        replied_by: userId,
        replied_at: existing.replied_at ?? ctx.now,
        reply_count: sql<number>`reply_count + 1`,
        reply_updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning(['id', 'portal_link_id', 'project_id', 'reply_body', 'reply_count'])
      .executeTakeFirstOrThrow();

    const hydrated = await loadPortalFeedbackById(ctx.trx, ctx.orgId, updated.id);

    ctx.audit({
      projectId: updated.project_id,
      portalLinkId: updated.portal_link_id,
      feedbackId: updated.id,
      replyBody: auditValue(PORTAL_FEEDBACK_COLS, 'reply_body', updated.reply_body),
      replyCount: updated.reply_count,
    });

    return {
      feedback: hydrated,
    };
  },
});

export const projectPortalFeedbackResolve = defineCommand({
  name: 'projects.portal.feedback.resolve',
  input: zProjectPortalFeedbackResolveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'portal_feedback', [
      'resolution_status',
      'resolved_by',
      'resolved_at',
      'resolution_note',
    ]),
  ],
  target: (input) => ({ type: 'projects.portal_feedback', id: input.feedbackId }),
  handler: async (ctx, input): Promise<ProjectPortalFeedbackResolutionResult> => {
    const userId = userOf(ctx.actor);
    const preview = await ctx.trx
      .selectFrom('ludy_projects.portal_feedback')
      .select(['id', 'portal_link_id', 'project_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.feedbackId)
      .executeTakeFirst();
    if (!preview) throw portalFeedbackNotFound();

    // Lock parent project (FOR SHARE) before child portal_feedback (FOR UPDATE); portal_link is read-only here.
    const project = await loadProject(ctx.trx, ctx.orgId, preview.project_id, 'share');
    assertNotArchived(project);
    await loadPortalLink(ctx.trx, ctx.orgId, preview.portal_link_id, false);
    const hasMembership = await hasProjectWriteMembership(ctx.trx, ctx.orgId, project, ctx.role, userId);
    if (!hasMembership || !canWriteProject(ctx.role, project.status)) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền đánh dấu đã xử lý phản hồi này');
    }

    const existing = await ctx.trx
      .selectFrom('ludy_projects.portal_feedback')
      .select([
        'id',
        'portal_link_id',
        'project_id',
        'portal_task_id',
        'resolution_status',
        'resolution_note',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', preview.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw portalFeedbackNotFound();

    const nextResolutionNote =
      input.resolutionNote === undefined
        ? existing.resolution_status === 'resolved'
          ? existing.resolution_note
          : null
        : input.resolutionNote === null
          ? null
          : input.resolutionNote.trim().length > 0
            ? input.resolutionNote.trim()
            : null;

    const updated = await ctx.trx
      .updateTable('ludy_projects.portal_feedback')
      .set({
        resolution_status: 'resolved',
        resolved_by: userId,
        resolved_at: ctx.now,
        resolution_note: nextResolutionNote,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning([
        'id',
        'portal_link_id',
        'project_id',
        'portal_task_id',
        'resolution_status',
        'resolved_by',
        'resolved_at',
        'resolution_note',
      ])
      .executeTakeFirstOrThrow();

    ctx.audit({
      projectId: updated.project_id,
      portalLinkId: updated.portal_link_id,
      feedbackId: updated.id,
      resolutionStatus: updated.resolution_status,
      resolutionNote: auditValue(PORTAL_FEEDBACK_COLS, 'resolution_note', updated.resolution_note),
      wasAlreadyResolved: existing.resolution_status === 'resolved',
    });

    if (existing.resolution_status !== 'resolved') {
      await ctx.emit('projects.portal.feedback.resolved', {
        projectId: updated.project_id,
        portalLinkId: updated.portal_link_id,
        feedbackId: updated.id,
        portalTaskId: updated.portal_task_id,
        resolvedBy: userId,
      });
    }

    return {
      feedbackId: updated.id,
      portalLinkId: updated.portal_link_id,
      projectId: updated.project_id,
      resolutionStatus: updated.resolution_status,
      resolvedBy: updated.resolved_by,
      resolvedAt: updated.resolved_at ? toIso(updated.resolved_at) : null,
    };
  },
});

export const projectPortalFeedbackReopen = defineCommand({
  name: 'projects.portal.feedback.reopen',
  input: zProjectPortalFeedbackReopenInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'portal_feedback', [
      'resolution_status',
      'resolved_by',
      'resolved_at',
      'resolution_note',
    ]),
  ],
  target: (input) => ({ type: 'projects.portal_feedback', id: input.feedbackId }),
  handler: async (ctx, input): Promise<ProjectPortalFeedbackResolutionResult> => {
    const userId = userOf(ctx.actor);
    const preview = await ctx.trx
      .selectFrom('ludy_projects.portal_feedback')
      .select(['id', 'portal_link_id', 'project_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.feedbackId)
      .executeTakeFirst();
    if (!preview) throw portalFeedbackNotFound();

    // Lock parent project (FOR SHARE) before child portal_feedback (FOR UPDATE); portal_link is read-only here.
    const project = await loadProject(ctx.trx, ctx.orgId, preview.project_id, 'share');
    assertNotArchived(project);
    await loadPortalLink(ctx.trx, ctx.orgId, preview.portal_link_id, false);
    const hasMembership = await hasProjectWriteMembership(ctx.trx, ctx.orgId, project, ctx.role, userId);
    if (!hasMembership || !canWriteProject(ctx.role, project.status)) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền mở lại phản hồi này');
    }

    const existing = await ctx.trx
      .selectFrom('ludy_projects.portal_feedback')
      .select([
        'id',
        'portal_link_id',
        'project_id',
        'portal_task_id',
        'resolution_status',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', preview.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw portalFeedbackNotFound();

    const updated = await ctx.trx
      .updateTable('ludy_projects.portal_feedback')
      .set({
        resolution_status: 'open',
        resolved_by: null,
        resolved_at: null,
        resolution_note: null,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning([
        'id',
        'portal_link_id',
        'project_id',
        'portal_task_id',
        'resolution_status',
        'resolved_by',
        'resolved_at',
      ])
      .executeTakeFirstOrThrow();

    ctx.audit({
      projectId: updated.project_id,
      portalLinkId: updated.portal_link_id,
      feedbackId: updated.id,
      resolutionStatus: updated.resolution_status,
      wasAlreadyOpen: existing.resolution_status === 'open',
    });

    if (existing.resolution_status !== 'open') {
      await ctx.emit('projects.portal.feedback.reopened', {
        projectId: updated.project_id,
        portalLinkId: updated.portal_link_id,
        feedbackId: updated.id,
        portalTaskId: updated.portal_task_id,
        reopenedBy: userId,
      });
    }

    return {
      feedbackId: updated.id,
      portalLinkId: updated.portal_link_id,
      projectId: updated.project_id,
      resolutionStatus: updated.resolution_status,
      resolvedBy: updated.resolved_by,
      resolvedAt: updated.resolved_at ? toIso(updated.resolved_at) : null,
    };
  },
});

export const projectPortalUpdateSaveDraft = defineCommand({
  name: 'projects.portal.update.save_draft',
  input: zProjectPortalUpdateSaveDraftInput,
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'portal_update', [
      'org_id',
      'id',
      'portal_link_id',
      'project_id',
      'title',
      'body_md',
      'status',
      'ai_assisted',
      'published_at',
      'published_by',
      'created_by',
      'created_at',
      'updated_at',
      'source_meeting_id',
    ]),
  ],
  target: (input) =>
    input.updateId
      ? { type: 'projects.portal_update', id: input.updateId }
      : { type: 'projects.portal_link', id: input.portalLinkId },
  handler: async (ctx, input): Promise<ProjectPortalUpdateMutateResult> => {
    const userId = userOf(ctx.actor);
    const link = await loadPortalLink(ctx.trx, ctx.orgId, input.portalLinkId, true);
    const project = await loadProject(ctx.trx, ctx.orgId, link.project_id, 'share');
    assertNotArchived(project);
    await assertCanManageLink(ctx.trx, ctx.orgId, ctx.role, project, userId, link.created_by, 'soạn cập nhật cổng khách hàng');
    if (link.revoked_at !== null) {
      throw new DomainError('PORTAL_LINK_REVOKED', 409, 'Liên kết cổng khách hàng đã bị thu hồi');
    }

    const title = input.title.trim();
    const bodyMd = input.bodyMd.trim();
    let saved: {
      id: string;
      portal_link_id: string;
      project_id: string;
      title: string;
      body_md: string;
      status: string;
      ai_assisted: boolean;
      published_at: Date | string | null;
      published_by: string | null;
      created_by: string;
      created_at: Date | string;
      updated_at: Date | string;
    };

    if (input.updateId) {
      const existing = await ctx.trx
        .selectFrom('ludy_projects.portal_update')
        .select(['id', 'portal_link_id', 'status', 'title', 'body_md', 'source_meeting_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.updateId)
        .where('portal_link_id', '=', link.id)
        .forUpdate()
        .executeTakeFirst();
      if (!existing) throw portalUpdateNotFound();
      if (existing.status !== 'draft') {
        throw new DomainError('PORTAL_UPDATE_ALREADY_PUBLISHED', 409, 'Cập nhật đã xuất bản không thể lưu đè dưới dạng nháp');
      }
      // A draft whose meeting went holds the mark in both its title and its body (#7196); the person who saves it again owns the text from then on (publish still refuses a mark left in either field), so it no longer goes with a meeting.
      // Both fields, not either: a person who types the mark into one field of a draft whose meeting is still there keeps the meeting's text in the other, and that draft must keep going with its meeting.
      const wasCleared = existing.title === PORTAL_UPDATE_CLEARED_MARK && existing.body_md === PORTAL_UPDATE_CLEARED_MARK;
      // A draft made from a meeting keeps its link when it is saved again (#7593, the Meetings PO standing in for the Projects PO, option B): a rewrite never unlinks, because "the meeting is not there for the person saving"
      // is also what an attendees-only meeting the editor cannot read answers, and a draft unlinked for that reason would stay with its text when the recorder deletes the meeting (the clear finds drafts by their link). Only a
      // cleared draft (the mark in both title and body) is the saver's own from then on, as before. The cost is the publish refusal below: a writer who cannot read the meeting cannot publish its draft; the recorder can, or the
      // writer starts a fresh one.
      const unlink = wasCleared;
      saved = await ctx.trx
        .updateTable('ludy_projects.portal_update')
        .set({
          title,
          body_md: bodyMd,
          ai_assisted: input.aiAssisted,
          updated_at: ctx.now,
          ...(unlink ? { source_meeting_id: null } : {}),
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returning([
          'id',
          'portal_link_id',
          'project_id',
          'title',
          'body_md',
          'status',
          'ai_assisted',
          'published_at',
          'published_by',
          'created_by',
          'created_at',
          'updated_at',
        ])
        .executeTakeFirstOrThrow();
    } else {
      // A new draft that says which meeting it was made from is linked to a meeting the caller reads (#7203): through the Meetings module's own query, as the caller, so a deleted meeting, an expired one, one of another
      // organization and a private meeting of another member all answer MEETING_NOT_FOUND, with no way to tell them apart. A draft saved after its meeting went would otherwise keep its text for good, because the clear
      // runs when the meeting is deleted (#7196) and never again; and a draft linked to a meeting its writer cannot read would go blank when that meeting's recorder deletes it.
      if (input.sourceMeetingId !== undefined) {
        const meeting = await ctx.query('meetings.meeting.get', { meetingId: input.sourceMeetingId });
        if (meeting.status !== 'ok') {
          throw new DomainError('PORTAL_UPDATE_SOURCE_GONE', 409, 'Cuộc họp nguồn của bản nháp này không còn hoặc không đọc được; hãy mở lại từ cuộc họp');
        }
      }
      const countRow = await ctx.trx
        .selectFrom('ludy_projects.portal_update')
        .select(sql<string>`pg_catalog.count(*)::text`.as('count'))
        .where('org_id', '=', ctx.orgId)
        .where('portal_link_id', '=', link.id)
        .executeTakeFirst();
      if (Number(countRow?.count ?? 0) >= PROJECT_PORTAL_UPDATES_MAX) {
        throw new DomainError('PORTAL_UPDATE_LIMIT_REACHED', 422, 'Liên kết đã đạt giới hạn tối đa số bản cập nhật');
      }
      saved = await ctx.trx
        .insertInto('ludy_projects.portal_update')
        .values({
          org_id: ctx.orgId,
          portal_link_id: link.id,
          project_id: link.project_id,
          title,
          body_md: bodyMd,
          status: 'draft',
          ai_assisted: input.aiAssisted,
          published_at: null,
          published_by: null,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
          source_meeting_id: input.sourceMeetingId ?? null,
        })
        .returning([
          'id',
          'portal_link_id',
          'project_id',
          'title',
          'body_md',
          'status',
          'ai_assisted',
          'published_at',
          'published_by',
          'created_by',
          'created_at',
          'updated_at',
        ])
        .executeTakeFirstOrThrow();
    }

    ctx.audit({
      projectId: saved.project_id,
      portalLinkId: saved.portal_link_id,
      portalUpdateId: saved.id,
      title: auditValue(PORTAL_UPDATE_COLS, 'title', saved.title),
      bodyMd: auditValue(PORTAL_UPDATE_COLS, 'body_md', saved.body_md),
      aiAssisted: saved.ai_assisted,
      status: saved.status,
    });

    return {
      update: {
        id: saved.id,
        portalLinkId: saved.portal_link_id,
        projectId: saved.project_id,
        title: saved.title,
        bodyMd: saved.body_md,
        status: saved.status as ProjectPortalUpdateStatus,
        aiAssisted: Boolean(saved.ai_assisted),
        publishedAt: saved.published_at ? toIso(saved.published_at) : null,
        publishedBy: saved.published_by,
        publishedByName: null,
        createdBy: saved.created_by,
        createdAt: toIso(saved.created_at),
        updatedAt: toIso(saved.updated_at),
      },
    };
  },
});

export const projectPortalUpdatePublish = defineCommand({
  name: 'projects.portal.update.publish',
  input: zProjectPortalUpdatePublishInput,
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  writes: [tableWrite(TABLES, 'ludy_projects', 'portal_update', ['status', 'published_at', 'published_by', 'updated_at'])],
  target: (input) => ({ type: 'projects.portal_update', id: input.updateId }),
  handler: async (ctx, input): Promise<ProjectPortalUpdateMutateResult> => {
    const userId = userOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_projects.portal_update')
      .select([
        'id',
        'portal_link_id',
        'project_id',
        'title',
        'body_md',
        'status',
        'ai_assisted',
        'source_meeting_id',
        'published_at',
        'published_by',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.updateId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw portalUpdateNotFound();

    const link = await loadPortalLink(ctx.trx, ctx.orgId, existing.portal_link_id, true);
    const project = await loadProject(ctx.trx, ctx.orgId, link.project_id, 'share');
    assertNotArchived(project);
    await assertCanManageLink(ctx.trx, ctx.orgId, ctx.role, project, userId, link.created_by, 'xuất bản cập nhật cổng khách hàng');
    if (link.revoked_at !== null) {
      throw new DomainError('PORTAL_LINK_REVOKED', 409, 'Liên kết cổng khách hàng đã bị thu hồi');
    }

    // A draft whose meeting was deleted, redacted or text-shredded holds the mark its text was replaced with (by the Meetings module's meeting-copies definer, #7196): it is not published until a person writes the text again.
    if (existing.status === 'draft' && (existing.title === PORTAL_UPDATE_CLEARED_MARK || existing.body_md === PORTAL_UPDATE_CLEARED_MARK)) {
      throw new DomainError('PORTAL_UPDATE_SOURCE_GONE', 409, 'Cuộc họp nguồn của bản nháp này đã bị xóa hoặc chỉnh sửa; hãy viết lại nội dung trước khi xuất bản');
    }
    // A draft made from a meeting is published only while that meeting is still there to the publisher (#7286): the save checks it (#7203), but a delete that commits between that check and the save's commit clears no text
    // (the meeting-copies definer cannot see an uncommitted draft), so the draft would keep it. Read again here, under the publisher's own row security as at the save; a meeting the publisher cannot read is
    // refused too, as the meeting's own answer does not tell a deleted meeting from a private one. A published update is returned as it is below, so this runs for a draft only.
    if (existing.status === 'draft' && existing.source_meeting_id !== null) {
      if (!(await sourceMeetingThere(ctx, existing.source_meeting_id))) {
        throw new DomainError('PORTAL_UPDATE_SOURCE_GONE', 409, 'Cuộc họp nguồn của bản nháp này không còn hoặc bạn không đọc được; hãy nhờ người ghi cuộc họp xuất bản, hoặc xóa bản nháp rồi soạn bản mới từ cuộc họp');
      }
    }
    // A draft is published only in the version the person looked at (#7195, #7242): a teammate's edit made after the list was opened changes `updated_at`, and the publish is refused until the person has seen the new text.
    // A draft that is already published is returned as it is, as before, so a retried publish stays harmless.
    if (existing.status !== 'published' && toIso(existing.updated_at) !== input.expectedUpdatedAt) {
      throw new DomainError('PORTAL_UPDATE_STALE', 409, 'Bản nháp đã được sửa sau khi bạn mở nó; hãy xem lại nội dung mới trước khi xuất bản');
    }

    const updated =
      existing.status === 'published' && existing.published_at !== null
        ? existing
        : await ctx.trx
            .updateTable('ludy_projects.portal_update')
            .set({
              status: 'published',
              published_at: ctx.now,
              published_by: userId,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', existing.id)
            .returning([
              'id',
              'portal_link_id',
              'project_id',
              'title',
              'body_md',
              'status',
              'ai_assisted',
              'published_at',
              'published_by',
              'created_by',
              'created_at',
              'updated_at',
            ])
            .executeTakeFirstOrThrow();

    const profiles = updated.published_by ? await memberProfilesMap(ctx.trx, [updated.published_by]) : new Map();
    const prof = updated.published_by ? profiles.get(updated.published_by) : undefined;
    const publishedByName = prof?.displayName ?? prof?.email ?? null;

    ctx.audit({
      projectId: updated.project_id,
      portalLinkId: updated.portal_link_id,
      portalUpdateId: updated.id,
      aiAssisted: updated.ai_assisted,
      publishedAt: updated.published_at ? toIso(updated.published_at) : null,
    });
    if (existing.status !== 'published') {
      await ctx.activity('projects.project', updated.project_id, 'projects.portal_update_published', 'Đã xuất bản cập nhật lên cổng khách hàng');
    }

    return {
      update: {
        id: updated.id,
        portalLinkId: updated.portal_link_id,
        projectId: updated.project_id,
        title: updated.title,
        bodyMd: updated.body_md,
        status: updated.status as ProjectPortalUpdateStatus,
        aiAssisted: Boolean(updated.ai_assisted),
        publishedAt: updated.published_at ? toIso(updated.published_at) : null,
        publishedBy: updated.published_by,
        publishedByName,
        createdBy: updated.created_by,
        createdAt: toIso(updated.created_at),
        updatedAt: toIso(updated.updated_at),
      },
    };
  },
});

export const projectPortalUpdateDelete = defineCommand({
  name: 'projects.portal.update.delete',
  input: zProjectPortalUpdateDeleteInput,
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  writes: [tableWrite(TABLES, 'ludy_projects', 'portal_update', ['org_id', 'id'])],
  target: (input) => ({ type: 'projects.portal_update', id: input.updateId }),
  handler: async (ctx, input): Promise<ProjectPortalUpdateDeleteResult> => {
    const userId = userOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_projects.portal_update')
      .select(['id', 'portal_link_id', 'project_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.updateId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw portalUpdateNotFound();

    const link = await loadPortalLink(ctx.trx, ctx.orgId, existing.portal_link_id, true);
    const project = await loadProject(ctx.trx, ctx.orgId, link.project_id, 'share');
    assertNotArchived(project);
    await assertCanManageLink(ctx.trx, ctx.orgId, ctx.role, project, userId, link.created_by, 'xóa cập nhật cổng khách hàng');

    await ctx.trx
      .deleteFrom('ludy_projects.portal_update')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      projectId: existing.project_id,
      portalLinkId: existing.portal_link_id,
      portalUpdateId: existing.id,
      deleted: true,
    });

    return { updateId: existing.id, deleted: true };
  },
});

export const projectPortalStatusDraftSource = defineQuery({
  name: 'projects.portal.status_draft_source',
  input: z.strictObject({ portalLinkId: zId }),
  access: WRITERS,
  handler: async (ctx, input): Promise<ProjectPortalStatusDraftSource> => {
    const userId = userOf(ctx.actor);
    const link = await loadPortalLink(ctx.trx, ctx.orgId, input.portalLinkId);
    const project = await loadProject(ctx.trx, ctx.orgId, link.project_id);
    assertNotArchived(project);
    await assertCanManageLink(ctx.trx, ctx.orgId, ctx.role, project, userId, link.created_by, 'soạn gợi ý cập nhật cho liên kết');
    if (link.revoked_at !== null) {
      throw new DomainError('PORTAL_LINK_REVOKED', 409, 'Liên kết cổng khách hàng đã bị thu hồi');
    }

    const [meta, taskRowsRes, feedbackRowsRes, budgetSummary] = await Promise.all([
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
      sql<{
        id: string;
        title: string | null;
        client_title: string | null;
        summary: string | null;
        status: PortalTaskStatus;
        due: Date | string | null;
        tainted: boolean;
        source_ref: unknown;
        from_meeting: boolean;
      }>`
        SELECT
          pt.id,
          CASE
            WHEN m.from_meeting THEN pt.client_title
            ELSE COALESCE(pt.client_title, t.title)
          END AS title,
          pt.client_title,
          pt.client_summary AS summary,
          t.status,
          CASE
            WHEN ${link.show_due_date}::boolean AND t.due IS NOT NULL THEN t.due
            ELSE NULL
          END AS due,
          t.tainted,
          t.source_ref,
          m.from_meeting
        FROM ludy_projects.portal_task pt
        JOIN ludy_projects.project_task pjt
          ON pjt.org_id = pt.org_id
         AND pjt.project_id = pt.project_id
         AND pjt.task_id = pt.task_id
        JOIN ludy_kernel.task t
          ON t.org_id = pt.org_id
         AND t.id = pt.task_id
        CROSS JOIN LATERAL (
          SELECT COALESCE((
            pg_catalog.jsonb_typeof(t.source_ref) = 'object'
            AND (
              pg_catalog.left(t.source_ref ->> 'type', 9) = 'meetings.'
              OR pg_catalog.left(t.source_ref ->> 'via', 9) = 'meetings.'
              OR (
                t.source_ref ->> 'type' = 'projects.roadmap_item'
                AND EXISTS (
                  SELECT 1
                  FROM ludy_projects.roadmap_signal rs
                  WHERE rs.org_id = t.org_id
                    AND rs.roadmap_item_id = CASE
                      WHEN t.source_ref ->> 'id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (t.source_ref ->> 'id')::uuid
                    END
                    AND rs.source_type = 'meetings.meeting'
                )
              )
            )
          ), false) AS from_meeting
        ) m
        WHERE pt.org_id = ${ctx.orgId}::uuid
          AND pt.portal_link_id = ${link.id}::uuid
          AND pt.project_id = ${link.project_id}::uuid
          AND (pt.client_title IS NOT NULL OR NOT m.from_meeting)
        ORDER BY pt.sort_order ASC, pt.created_at ASC, pt.id ASC
        LIMIT 50`.execute(ctx.trx),
      sql<{
        id: string;
        verdict: ProjectPortalFeedbackVerdict;
        author_name: string;
        body: string | null;
        tainted: boolean;
      }>`
        SELECT
          pf.id,
          pf.verdict,
          pf.author_name,
          pf.body,
          pf.tainted
        FROM ludy_projects.portal_feedback pf
        WHERE pf.org_id = ${ctx.orgId}::uuid
          AND pf.portal_link_id = ${link.id}::uuid
          AND pf.project_id = ${link.project_id}::uuid
        ORDER BY pf.created_at DESC, pf.id DESC
        LIMIT 20`.execute(ctx.trx),
      loadProjectBudgetSummary(ctx.trx, ctx.orgId, project),
    ]);

    // Client-safe budget progress only (% and hours when hasBudget): never load or expose internal cost/margin fields.
    const budgetHealth: ProjectPortalStatusDraftBudgetHealth | undefined = budgetSummary.hasBudget
      ? {
          burnPct: budgetSummary.burnPct,
          hoursBurnPct: budgetSummary.hoursBurnPct,
          budgetHours: budgetSummary.budgetHours,
          hoursUsed: budgetSummary.hoursUsed,
          status: budgetSummary.status,
        }
      : undefined;

    return {
      portalLabel: link.label,
      projectName: project.name,
      todayVn: meta.todayVn,
      aiStopped: meta.aiStopped,
      aiBudgetSpent: meta.aiBudgetSpent,
      ...(budgetHealth ? { budgetHealth } : {}),
      tasks: taskRowsRes.rows.flatMap((r) => {
        if (!r.title || !r.title.trim()) return [];
        const refObj =
          r.source_ref && typeof r.source_ref === 'object' && !Array.isArray(r.source_ref)
            ? (r.source_ref as Record<string, unknown>)
            : null;
        const sourceRef = refObj
          ? {
              ...(typeof refObj.type === 'string' ? { type: refObj.type } : {}),
              ...(typeof refObj.via === 'string' ? { via: refObj.via } : {}),
            }
          : null;
        return [
          {
            id: r.id,
            title: r.title,
            summary: r.summary,
            status: r.status,
            due: r.due ? toIso(r.due) : null,
            tainted: Boolean(r.tainted),
            clientTitle: r.client_title,
            sourceRef,
            fromMeeting: Boolean(r.from_meeting),
          },
        ];
      }),
      feedback: feedbackRowsRes.rows.map((r) => ({
        id: r.id,
        verdict: r.verdict,
        authorName: r.author_name,
        body: r.body,
        tainted: true as const,
      })),
    };
  },
});

export const portalOtpMailData = defineCommand({
  name: 'projects.portal.otp_mail_data',
  input: z.strictObject({
    otpId: zId,
    wrapKey: z.string().regex(/^[a-p]{64}$/),
  }),
  sealedInput: ['wrapKey'],
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [tableWrite(TABLES, 'ludy_projects', 'portal_otp', ['otp_sha256', 'expires_at'])],
  handler: async (
    ctx,
    input,
  ): Promise<{
    sealedCode: string;
    portalLabel: string;
    expiresAt: string;
  } | null> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ worker hệ thống mới đọc được dữ liệu mã OTP cổng khách hàng');
    }
    const expiresAt = new Date(Math.max(ctx.now.getTime(), Date.now()) + PORTAL_OTP_TTL_MS);
    const { rows } = await sql<{
      data: {
        otpId: string;
        portalLinkId: string;
        portalLabel: string;
        email: string;
        code: string;
        expiresAt: string;
      } | null;
    }>`
      SELECT ludy_projects.portal_otp_issue(
        ${input.otpId}::uuid,
        ${expiresAt}::timestamptz,
        ${ctx.now}::timestamptz
      ) AS data`.execute(ctx.trx);
    const issued = rows[0]?.data ?? null;
    if (!issued) return null;
    ctx.audit({ otpId: issued.otpId, portalLinkId: issued.portalLinkId });
    return {
      sealedCode: sealEphemeralOtpCode(issued.code, input.wrapKey, `${issued.portalLinkId}:${issued.otpId}`),
      portalLabel: issued.portalLabel,
      expiresAt: issued.expiresAt,
    };
  },
});

const PORTAL_FEEDBACK_TASK_DESCRIPTION_MAX = 10000;
const PORTAL_COMMS_PARTICIPANTS_NOTIFY_MAX = 100;

function portalFeedbackVerdictLabel(verdict: ProjectPortalFeedbackVerdict): string {
  if (verdict === 'approved') return 'Đã duyệt';
  if (verdict === 'changes_requested') return 'Yêu cầu chỉnh sửa';
  return 'Nhận xét';
}

function buildPortalFeedbackBody(input: {
  verdict: ProjectPortalFeedbackVerdict;
  deliverableTitle: string | null;
  authorName: string;
  body: string | null;
  note?: string | undefined;
  maxLength: number;
}): string {
  const verdictLabel = portalFeedbackVerdictLabel(input.verdict);
  const header = input.deliverableTitle
    ? `[Cổng khách hàng | ${verdictLabel}] ${input.deliverableTitle}`
    : `[Cổng khách hàng | ${verdictLabel}]`;
  const lines = [header, `Khách hàng: ${input.authorName}`];
  const bodyTrimmed = input.body?.trim();
  if (bodyTrimmed) lines.push(`Nội dung: ${bodyTrimmed}`);
  const noteTrimmed = input.note?.trim();
  if (noteTrimmed) lines.push(`Ghi chú: ${noteTrimmed}`);
  return lines.join('\n').slice(0, input.maxLength);
}

function buildPortalFeedbackThreadTitle(input: {
  verdict: ProjectPortalFeedbackVerdict;
  deliverableTitle: string | null;
  authorName: string;
  body: string | null;
}): string {
  const verdictLabel = portalFeedbackVerdictLabel(input.verdict);
  const firstBodyLine = input.body?.trim().split('\n')[0]?.trim() || null;
  const subject = input.deliverableTitle ?? firstBodyLine ?? `Phản hồi từ ${input.authorName}`;
  return `[${verdictLabel}] ${subject}`.slice(0, PROJECT_COMMS_THREAD_TITLE_MAX);
}

function buildPortalFeedbackTaskTitle(input: {
  verdict: ProjectPortalFeedbackVerdict;
  deliverableTitle: string | null;
  authorName: string;
  body: string | null;
  overrideTitle?: string | undefined;
}): string {
  const override = input.overrideTitle?.trim();
  if (override) return override.slice(0, PROJECT_PORTAL_FEEDBACK_TASK_TITLE_MAX);
  const verdictLabel = portalFeedbackVerdictLabel(input.verdict);
  const firstBodyLine = input.body?.trim().split('\n')[0]?.trim() || null;
  if (input.verdict === 'changes_requested') {
    const subject = input.deliverableTitle ?? firstBodyLine ?? `phản hồi từ ${input.authorName}`;
    return `Chỉnh sửa: ${subject}`.slice(0, PROJECT_PORTAL_FEEDBACK_TASK_TITLE_MAX);
  }
  const subject = input.deliverableTitle ?? firstBodyLine ?? `Phản hồi từ ${input.authorName}`;
  return `[${verdictLabel}] ${subject}`.slice(0, PROJECT_PORTAL_FEEDBACK_TASK_TITLE_MAX);
}

async function loadScopedPortalFeedbackWithDeliverable(
  trx: Trx,
  orgId: string,
  projectId: string,
  feedbackId: string,
  lock = false,
): Promise<{
  id: string;
  portalLinkId: string;
  projectId: string;
  portalTaskId: string | null;
  verdict: ProjectPortalFeedbackVerdict;
  authorName: string;
  body: string | null;
  deliverableTitle: string | null;
  linkedTaskId: string | null;
  existingLinkedTaskId: string | null;
}> {
  let q = trx
    .selectFrom('ludy_projects.portal_feedback')
    .select([
      'id',
      'portal_link_id',
      'project_id',
      'portal_task_id',
      'verdict',
      'author_name',
      'body',
      'linked_task_id',
    ])
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('id', '=', feedbackId);
  if (lock) q = q.forUpdate();
  const feedback = await q.executeTakeFirst();
  if (!feedback) throw portalFeedbackNotFound();

  let deliverableTitle: string | null = null;
  let linkedTaskId: string | null = null;
  if (feedback.portal_task_id) {
    const pt = await trx
      .selectFrom('ludy_projects.portal_task as pt')
      .leftJoin('ludy_projects.project_task as pjt', (join) =>
        join
          .onRef('pjt.org_id', '=', 'pt.org_id')
          .onRef('pjt.project_id', '=', 'pt.project_id')
          .onRef('pjt.task_id', '=', 'pt.task_id'),
      )
      .leftJoin('ludy_kernel.task as t', (join) =>
        join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'),
      )
      .select([
        'pt.client_title',
        'pjt.task_id as project_task_ref',
        't.id as visible_task_id',
        't.title as task_title',
      ])
      .where('pt.org_id', '=', orgId)
      .where('pt.project_id', '=', projectId)
      .where('pt.id', '=', feedback.portal_task_id)
      .executeTakeFirst();
    if (pt) {
      deliverableTitle = pt.client_title ?? pt.task_title ?? null;
      if (pt.project_task_ref && pt.visible_task_id) {
        linkedTaskId = pt.visible_task_id;
      }
    }
  }

  return {
    id: feedback.id,
    portalLinkId: feedback.portal_link_id,
    projectId: feedback.project_id,
    portalTaskId: feedback.portal_task_id,
    verdict: feedback.verdict as ProjectPortalFeedbackVerdict,
    authorName: feedback.author_name,
    body: feedback.body,
    deliverableTitle,
    linkedTaskId,
    existingLinkedTaskId: feedback.linked_task_id,
  };
}

export const projectPortalFeedbackShareToComms = defineCommand({
  name: 'projects.portal.feedback.share_to_comms',
  input: zProjectPortalFeedbackShareToCommsInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_comms_channel', [
      'org_id',
      'project_id',
      'slug',
      'name',
      'description',
      'is_default',
      'archived_at',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_comms_thread', [
      'org_id',
      'project_id',
      'channel_id',
      'title',
      'status',
      'pinned',
      'linked_task_id',
      'created_by',
      'last_message_at',
      'message_count',
      'archived_at',
      'created_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_comms_message', [
      'org_id',
      'project_id',
      'thread_id',
      'author_user_id',
      'body',
      'mentions',
      'linked_task_id',
      'reactions',
      'edited_at',
      'deleted_at',
      'scheduled_for',
      'published_at',
      'created_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_comms_read', [
      'org_id',
      'project_id',
      'thread_id',
      'user_id',
      'last_read_at',
      'muted',
      'created_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.portal_feedback', id: input.feedbackId }),
  handler: async (ctx, input): Promise<ProjectPortalFeedbackShareToCommsResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    const feedback = await loadScopedPortalFeedbackWithDeliverable(ctx.trx, ctx.orgId, project.id, input.feedbackId);
    const messageBody = buildPortalFeedbackBody({
      verdict: feedback.verdict,
      deliverableTitle: feedback.deliverableTitle,
      authorName: feedback.authorName,
      body: feedback.body,
      note: input.note,
      maxLength: PROJECT_COMMS_MESSAGE_BODY_MAX,
    });

    let channelId: string;
    let threadId: string;
    let messageId: string;

    if (input.threadId !== undefined) {
      const thread = await ctx.trx
        .selectFrom('ludy_projects.project_comms_thread')
        .select(['id', 'channel_id', 'created_by', 'archived_at'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', input.threadId)
        .forUpdate()
        .executeTakeFirst();
      if (!thread) {
        throw new DomainError('COMMS_THREAD_NOT_FOUND', 404, 'Không tìm thấy chủ đề thảo luận');
      }
      if (input.channelId !== undefined && thread.channel_id !== input.channelId) {
        throw new DomainError('COMMS_THREAD_NOT_FOUND', 404, 'Không tìm thấy chủ đề thảo luận trong kênh đã chọn');
      }
      if (thread.archived_at !== null) {
        throw new DomainError('COMMS_THREAD_ARCHIVED', 409, 'Chủ đề thảo luận đã được lưu trữ');
      }

      const channel = await ctx.trx
        .selectFrom('ludy_projects.project_comms_channel')
        .select(['id', 'archived_at'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', thread.channel_id)
        .executeTakeFirst();
      if (!channel || channel.archived_at !== null) {
        throw new DomainError('COMMS_CHANNEL_ARCHIVED', 409, 'Kênh thảo luận đã được lưu trữ');
      }

      const priorParticipants = await ctx.trx
        .selectFrom('ludy_projects.project_comms_message')
        .select('author_user_id')
        .distinct()
        .where('org_id', '=', ctx.orgId)
        .where('thread_id', '=', thread.id)
        .where('deleted_at', 'is', null)
        .where((eb) => eb.or([eb('scheduled_for', 'is', null), eb('published_at', 'is not', null)]))
        .where('author_user_id', 'is not', null)
        .limit(PORTAL_COMMS_PARTICIPANTS_NOTIFY_MAX)
        .execute();

      const participantSet = new Set<string>();
      if (thread.created_by && thread.created_by !== userId) participantSet.add(thread.created_by);
      for (const row of priorParticipants) {
        if (row.author_user_id && row.author_user_id !== userId) participantSet.add(row.author_user_id);
      }

      const message = await ctx.trx
        .insertInto('ludy_projects.project_comms_message')
        .values({
          org_id: ctx.orgId,
          project_id: project.id,
          thread_id: thread.id,
          author_user_id: userId,
          body: messageBody,
          mentions: '[]',
          linked_task_id: feedback.linkedTaskId,
          reactions: '{}',
          edited_at: null,
          deleted_at: null,
          scheduled_for: null,
          published_at: null,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();

      await ctx.trx
        .updateTable('ludy_projects.project_comms_thread')
        .set({
          message_count: sql<number>`message_count + 1`,
          last_message_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', thread.id)
        .execute();

      await upsertReadCursor(ctx, project.id, thread.id, userId);

      const participantUserIds = [...participantSet];
      if (participantUserIds.length > 0) {
        await ctx.emit('projects.comms.message.posted', {
          projectId: project.id,
          channelId: thread.channel_id,
          threadId: thread.id,
          messageId: message.id,
          mentionUserIds: [],
          participantUserIds,
        });
      }

      channelId = thread.channel_id;
      threadId = thread.id;
      messageId = message.id;
    } else {
      if (input.channelId !== undefined) {
        const found = await ctx.trx
          .selectFrom('ludy_projects.project_comms_channel')
          .select(['id', 'archived_at'])
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('id', '=', input.channelId)
          .executeTakeFirst();
        if (!found) {
          throw new DomainError('COMMS_CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kênh thảo luận');
        }
        if (found.archived_at !== null) {
          throw new DomainError('COMMS_CHANNEL_ARCHIVED', 409, 'Kênh thảo luận đã được lưu trữ');
        }
        channelId = found.id;
      } else {
        const defaultChannel = await ensureDefaultChannel(ctx, project.id, userId);
        channelId = defaultChannel.id;
      }

      const threadTitle = buildPortalFeedbackThreadTitle({
        verdict: feedback.verdict,
        deliverableTitle: feedback.deliverableTitle,
        authorName: feedback.authorName,
        body: feedback.body,
      });

      const thread = await ctx.trx
        .insertInto('ludy_projects.project_comms_thread')
        .values({
          org_id: ctx.orgId,
          project_id: project.id,
          channel_id: channelId,
          title: threadTitle,
          status: 'open',
          pinned: false,
          linked_task_id: feedback.linkedTaskId,
          created_by: userId,
          last_message_at: ctx.now,
          message_count: 1,
          archived_at: null,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();

      const message = await ctx.trx
        .insertInto('ludy_projects.project_comms_message')
        .values({
          org_id: ctx.orgId,
          project_id: project.id,
          thread_id: thread.id,
          author_user_id: userId,
          body: messageBody,
          mentions: '[]',
          linked_task_id: feedback.linkedTaskId,
          reactions: '{}',
          edited_at: null,
          deleted_at: null,
          scheduled_for: null,
          published_at: null,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();

      await upsertReadCursor(ctx, project.id, thread.id, userId);

      threadId = thread.id;
      messageId = message.id;
    }

    ctx.audit({
      projectId: project.id,
      portalLinkId: feedback.portalLinkId,
      feedbackId: feedback.id,
      channelId,
      threadId,
      messageId,
    });

    return { channelId, threadId, messageId };
  },
});

// Calls kernel.task.create_from_template (human-only, always tainted: true for untrusted client portal feedback),
// so omits `writes` (matching projects.comms.message.convert_to_task and projects.project.create_from_template).
export const projectPortalFeedbackConvertToTask = defineCommand({
  name: 'projects.portal.feedback.convert_to_task',
  input: zProjectPortalFeedbackConvertToTaskInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'projects.portal_feedback', id: input.feedbackId }),
  handler: async (ctx, input): Promise<ProjectPortalFeedbackConvertToTaskResult> => {
    const userId = userOf(ctx.actor);
    // Lock parent project (FOR UPDATE) before child portal_feedback (FOR UPDATE), matching projectTaskRemove.
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    const feedback = await loadScopedPortalFeedbackWithDeliverable(
      ctx.trx,
      ctx.orgId,
      project.id,
      input.feedbackId,
      true,
    );

    if (feedback.existingLinkedTaskId !== null) {
      const existingPt = await ctx.trx
        .selectFrom('ludy_projects.project_task as pt')
        .leftJoin('ludy_kernel.task as lt', (join) =>
          join.onRef('lt.org_id', '=', 'pt.org_id').onRef('lt.id', '=', 'pt.task_id'),
        )
        .select(['pt.id', 'pt.task_id', 'pt.task_number', 'lt.id as visible_task_id'])
        .where('pt.org_id', '=', ctx.orgId)
        .where('pt.project_id', '=', project.id)
        .where('pt.task_id', '=', feedback.existingLinkedTaskId)
        .executeTakeFirst();
      if (existingPt) {
        let existingTaskKey: string | null = null;
        if (existingPt.visible_task_id !== null && existingPt.task_number !== null) {
          const binding = await ctx.trx
            .selectFrom('ludy_projects.github_project_binding')
            .select('task_key_prefix')
            .where('org_id', '=', ctx.orgId)
            .where('project_id', '=', project.id)
            .where('github_enabled', '=', true)
            .executeTakeFirst();
          existingTaskKey = formatProjectTaskKey(binding?.task_key_prefix, existingPt.task_number);
        }
        ctx.audit({
          projectId: project.id,
          portalLinkId: feedback.portalLinkId,
          feedbackId: feedback.id,
          taskId: existingPt.task_id,
          projectTaskId: existingPt.id,
          alreadyLinked: true,
          origin: input.fromDigest ? 'portal_feedback_digest' : 'portal_feedback',
        });
        return {
          taskId: existingPt.task_id,
          projectTaskId: existingPt.id,
          taskKey: existingTaskKey,
        };
      }
    }

    const taskTitle = buildPortalFeedbackTaskTitle({
      verdict: feedback.verdict,
      deliverableTitle: feedback.deliverableTitle,
      authorName: feedback.authorName,
      body: feedback.body,
      overrideTitle: input.title,
    });
    const taskDescription = buildPortalFeedbackBody({
      verdict: feedback.verdict,
      deliverableTitle: feedback.deliverableTitle,
      authorName: feedback.authorName,
      body: feedback.body,
      note: input.digestSummary,
      maxLength: PORTAL_FEEDBACK_TASK_DESCRIPTION_MAX,
    });
    const priority: ProjectTaskPriority =
      input.priority ?? (feedback.verdict === 'changes_requested' ? 'high' : 'medium');

    const { taskId } = await ctx.run<{ taskId: string }>('kernel.task.create_from_template', {
      templateId: null,
      title: taskTitle,
      description: taskDescription,
      due: null,
      tainted: true,
    });

    const columns = await loadProjectColumns(ctx.trx, ctx.orgId, project.id, false);
    const columnId = columns.length > 0 ? resolveTaskColumnId(columns, null, 'todo') : null;
    const taskNumber = await allocateProjectTaskNumber(ctx.trx, ctx.orgId, project.id, ctx.now);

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

    const insertedPt = await ctx.trx
      .insertInto('ludy_projects.project_task')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        task_id: taskId,
        task_number: taskNumber,
        column_id: columnId,
        priority,
        issue_type: 'task',
        added_by: userId,
        created_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    await ctx.trx
      .updateTable('ludy_projects.portal_feedback')
      .set({ linked_task_id: taskId })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', feedback.id)
      .execute();

    ctx.audit({
      projectId: project.id,
      portalLinkId: feedback.portalLinkId,
      feedbackId: feedback.id,
      taskId,
      projectTaskId: insertedPt.id,
      priority,
      tainted: true,
      origin: input.fromDigest ? 'portal_feedback_digest' : 'portal_feedback',
    });

    return {
      taskId,
      projectTaskId: insertedPt.id,
      taskKey,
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
  projectPortalFeedbackReply,
  projectPortalFeedbackResolve,
  projectPortalFeedbackReopen,
  projectPortalFeedbackShareToComms,
  projectPortalFeedbackConvertToTask,
  projectPortalUpdateSaveDraft,
  projectPortalUpdatePublish,
  projectPortalUpdateDelete,
  portalOtpMailData,
  ...projectPortalDocRequestCommands,
  ...projectPortalCsatCommands,
] as const;

export const projectPortalFeedbackDigestSource = defineQuery({
  name: 'projects.portal.feedback.digest_source',
  input: z.strictObject({
    projectId: zId,
    portalLinkId: zId.optional(),
  }),
  access: READERS,
  handler: async (ctx, input): Promise<ProjectPortalFeedbackDigestSource> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertNotArchived(project);

    let portalLink: PortalLinkRow | null = null;
    if (input.portalLinkId !== undefined) {
      const loadedLink = await loadPortalLink(ctx.trx, ctx.orgId, input.portalLinkId);
      if (loadedLink.project_id !== project.id) throw portalLinkNotFound();
      portalLink = loadedLink;
    }

    const [meta, feedbackRowsRes] = await Promise.all([
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
      sql<{
        id: string;
        portal_task_id: string | null;
        task_title: string | null;
        verdict: ProjectPortalFeedbackVerdict;
        author_name: string;
        body: string | null;
        reply_body: string | null;
        created_at: Date | string;
      }>`
        SELECT
          pf.id,
          pf.portal_task_id,
          CASE
            WHEN pt.id IS NULL THEN NULL
            WHEN m.from_meeting THEN pt.client_title
            ELSE COALESCE(pt.client_title, t.title)
          END AS task_title,
          pf.verdict,
          pf.author_name,
          pf.body,
          pf.reply_body,
          pf.created_at
        FROM ludy_projects.portal_feedback pf
        LEFT JOIN ludy_projects.portal_task pt
          ON pt.org_id = pf.org_id
         AND pt.project_id = pf.project_id
         AND pt.id = pf.portal_task_id
        LEFT JOIN ludy_kernel.task t
          ON t.org_id = pt.org_id
         AND t.id = pt.task_id
        LEFT JOIN LATERAL (
          SELECT COALESCE((
            t.id IS NOT NULL
            AND pg_catalog.jsonb_typeof(t.source_ref) = 'object'
            AND (
              pg_catalog.left(t.source_ref ->> 'type', 9) = 'meetings.'
              OR pg_catalog.left(t.source_ref ->> 'via', 9) = 'meetings.'
              OR (
                t.source_ref ->> 'type' = 'projects.roadmap_item'
                AND EXISTS (
                  SELECT 1
                  FROM ludy_projects.roadmap_signal rs
                  WHERE rs.org_id = t.org_id
                    AND rs.roadmap_item_id = CASE
                      WHEN t.source_ref ->> 'id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (t.source_ref ->> 'id')::uuid
                    END
                    AND rs.source_type = 'meetings.meeting'
                )
              )
            )
          ), false) AS from_meeting
        ) m ON true
        WHERE pf.org_id = ${ctx.orgId}::uuid
          AND pf.project_id = ${project.id}::uuid
          ${portalLink ? sql`AND pf.portal_link_id = ${portalLink.id}::uuid` : sql``}
        ORDER BY pf.created_at DESC, pf.id DESC
        LIMIT 60`.execute(ctx.trx),
    ]);

    return {
      projectId: project.id,
      portalLinkId: portalLink?.id ?? null,
      projectName: project.name,
      portalLabel: portalLink?.label ?? project.name,
      aiAllowed: ctx.role !== 'viewer',
      aiStopped: meta.aiStopped,
      aiBudgetSpent: meta.aiBudgetSpent,
      feedback: feedbackRowsRes.rows.map((r) => ({
        id: r.id,
        portalTaskId: r.portal_task_id,
        taskTitle: r.task_title && r.task_title.trim().length > 0 ? r.task_title : null,
        verdict: r.verdict,
        authorName: r.author_name,
        body: r.body,
        replyBody: r.reply_body,
        createdAt: toIso(r.created_at),
      })),
    };
  },
});

export const projectPortalFeedbackReplyDraftSource = defineQuery({
  name: 'projects.portal.feedback.reply_draft_source',
  input: z.strictObject({
    projectId: zId,
    feedbackId: zId,
  }),
  access: READERS,
  handler: async (ctx, input): Promise<ProjectPortalReplyDraftSource> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertNotArchived(project);

    const feedbackRow = await ctx.trx
      .selectFrom('ludy_projects.portal_feedback')
      .select([
        'id',
        'portal_link_id',
        'project_id',
        'portal_task_id',
        'verdict',
        'author_name',
        'body',
        'resolution_status',
        'linked_task_id',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.feedbackId)
      .executeTakeFirst();
    if (!feedbackRow) throw portalFeedbackNotFound();

    const link = await loadPortalLink(ctx.trx, ctx.orgId, feedbackRow.portal_link_id);
    if (link.project_id !== project.id) throw portalLinkNotFound();

    // Hard Negative Boundary (#9788): reads ONLY allowlisted public-safe portal tables + non-monetary budget summary.
    // NEVER reads project_expense, project_cost_rate, project_comms_message, task_comment, ludy_notes, or unshared tasks.
    const [meta, budgetSummary, portalTaskRes, linkedRevisionRes, milestonesRes, deliverablesRes] = await Promise.all([
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
      loadProjectBudgetSummary(ctx.trx, ctx.orgId, project),
      feedbackRow.portal_task_id
        ? sql<{
            title: string | null;
            summary: string | null;
            status: PortalTaskStatus;
            due_day: string | null;
          }>`
            SELECT
              CASE
                WHEN m.from_meeting THEN pt.client_title
                ELSE COALESCE(pt.client_title, t.title)
              END AS title,
              pt.client_summary AS summary,
              t.status,
              CASE
                WHEN ${link.show_due_date}::boolean AND t.due IS NOT NULL
                  THEN pg_catalog.to_char(t.due AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD')
                ELSE NULL
              END AS due_day
            FROM ludy_projects.portal_task pt
            JOIN ludy_projects.project_task pjt
              ON pjt.org_id = pt.org_id
             AND pjt.project_id = pt.project_id
             AND pjt.task_id = pt.task_id
            JOIN ludy_kernel.task t
              ON t.org_id = pt.org_id
             AND t.id = pt.task_id
            CROSS JOIN LATERAL (
              SELECT COALESCE((
                pg_catalog.jsonb_typeof(t.source_ref) = 'object'
                AND (
                  pg_catalog.left(t.source_ref ->> 'type', 9) = 'meetings.'
                  OR pg_catalog.left(t.source_ref ->> 'via', 9) = 'meetings.'
                  OR (
                    t.source_ref ->> 'type' = 'projects.roadmap_item'
                    AND EXISTS (
                      SELECT 1
                      FROM ludy_projects.roadmap_signal rs
                      WHERE rs.org_id = t.org_id
                        AND rs.roadmap_item_id = CASE
                          WHEN t.source_ref ->> 'id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (t.source_ref ->> 'id')::uuid
                        END
                        AND rs.source_type = 'meetings.meeting'
                    )
                  )
                )
              ), false) AS from_meeting
            ) m
            WHERE pt.org_id = ${ctx.orgId}::uuid
              AND pt.portal_link_id = ${link.id}::uuid
              AND pt.project_id = ${project.id}::uuid
              AND pt.id = ${feedbackRow.portal_task_id}::uuid
              AND (pt.client_title IS NOT NULL OR NOT m.from_meeting)
            LIMIT 1`.execute(ctx.trx)
        : Promise.resolve({ rows: [] as Array<{ title: string | null; summary: string | null; status: PortalTaskStatus; due_day: string | null }> }),
      feedbackRow.linked_task_id
        ? sql<{ status: PortalTaskStatus }>`
            SELECT lt.status
            FROM ludy_projects.project_task pjt
            JOIN ludy_kernel.task lt
              ON lt.org_id = pjt.org_id
             AND lt.id = pjt.task_id
            WHERE pjt.org_id = ${ctx.orgId}::uuid
              AND pjt.project_id = ${project.id}::uuid
              AND pjt.task_id = ${feedbackRow.linked_task_id}::uuid
            LIMIT 1`.execute(ctx.trx)
        : Promise.resolve({ rows: [] as Array<{ status: PortalTaskStatus }> }),
      sql<{
        name: string;
        status: 'open' | 'completed' | 'archived';
        target_date: string | null;
        total_tasks: number;
        done_tasks: number;
        progress_pct: number;
      }>`
        SELECT
          pm.name,
          pm.status,
          CASE
            WHEN ${link.show_due_date}::boolean AND pm.target_on IS NOT NULL
              THEN pg_catalog.to_char(pm.target_on, 'YYYY-MM-DD')
            ELSE NULL
          END AS target_date,
          pg_catalog.count(*)::int AS total_tasks,
          pg_catalog.count(*) FILTER (WHERE t.status = 'done')::int AS done_tasks,
          CASE
            WHEN pg_catalog.count(*) > 0
              THEN pg_catalog.round((pg_catalog.count(*) FILTER (WHERE t.status = 'done')::numeric * 100) / pg_catalog.count(*)::numeric)::int
            ELSE 0
          END AS progress_pct
        FROM ludy_projects.portal_task pt
        JOIN ludy_projects.project_task pjt
          ON pjt.org_id = pt.org_id
         AND pjt.project_id = pt.project_id
         AND pjt.task_id = pt.task_id
        JOIN ludy_kernel.task t
          ON t.org_id = pt.org_id
         AND t.id = pt.task_id
        JOIN ludy_projects.project_milestone pm
          ON pm.org_id = pjt.org_id
         AND pm.project_id = pjt.project_id
         AND pm.id = pjt.milestone_id
        CROSS JOIN LATERAL (
          SELECT COALESCE((
            pg_catalog.jsonb_typeof(t.source_ref) = 'object'
            AND (
              pg_catalog.left(t.source_ref ->> 'type', 9) = 'meetings.'
              OR pg_catalog.left(t.source_ref ->> 'via', 9) = 'meetings.'
              OR (
                t.source_ref ->> 'type' = 'projects.roadmap_item'
                AND EXISTS (
                  SELECT 1
                  FROM ludy_projects.roadmap_signal rs
                  WHERE rs.org_id = t.org_id
                    AND rs.roadmap_item_id = CASE
                      WHEN t.source_ref ->> 'id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (t.source_ref ->> 'id')::uuid
                    END
                    AND rs.source_type = 'meetings.meeting'
                )
              )
            )
          ), false) AS from_meeting
        ) m
        WHERE pt.org_id = ${ctx.orgId}::uuid
          AND pt.portal_link_id = ${link.id}::uuid
          AND pt.project_id = ${project.id}::uuid
          AND (pt.client_title IS NOT NULL OR NOT m.from_meeting)
        GROUP BY pm.id, pm.name, pm.status, pm.target_on, pm.sort_key, pm.created_at
        ORDER BY pm.sort_key ASC, pm.created_at ASC, pm.id ASC
        LIMIT 10`.execute(ctx.trx),
      sql<{ filename: string }>`
        SELECT ta.filename
        FROM ludy_projects.task_attachment ta
        JOIN ludy_projects.portal_task pt
          ON pt.org_id = ta.org_id
         AND pt.portal_link_id = ${link.id}::uuid
         AND pt.project_id = ta.project_id
         AND pt.task_id = ta.task_id
        JOIN ludy_projects.project_task pjt
          ON pjt.org_id = ta.org_id
         AND pjt.project_id = ta.project_id
         AND pjt.id = ta.project_task_id
         AND pjt.task_id = ta.task_id
        JOIN ludy_kernel.task t
          ON t.org_id = ta.org_id
         AND t.id = ta.task_id
        CROSS JOIN LATERAL (
          SELECT COALESCE((
            pg_catalog.jsonb_typeof(t.source_ref) = 'object'
            AND (
              pg_catalog.left(t.source_ref ->> 'type', 9) = 'meetings.'
              OR pg_catalog.left(t.source_ref ->> 'via', 9) = 'meetings.'
              OR (
                t.source_ref ->> 'type' = 'projects.roadmap_item'
                AND EXISTS (
                  SELECT 1
                  FROM ludy_projects.roadmap_signal rs
                  WHERE rs.org_id = t.org_id
                    AND rs.roadmap_item_id = CASE
                      WHEN t.source_ref ->> 'id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (t.source_ref ->> 'id')::uuid
                    END
                    AND rs.source_type = 'meetings.meeting'
                )
              )
            )
          ), false) AS from_meeting
        ) m
        WHERE ta.org_id = ${ctx.orgId}::uuid
          AND ta.project_id = ${project.id}::uuid
          AND ta.portal_curated = true
          AND (pt.client_title IS NOT NULL OR NOT m.from_meeting)
        ORDER BY
          ${feedbackRow.portal_task_id ? sql`(pt.id = ${feedbackRow.portal_task_id}::uuid) DESC,` : sql``}
          pt.sort_order ASC,
          ta.created_at ASC,
          ta.id ASC
        LIMIT 12`.execute(ctx.trx),
    ]);

    // Strictly non-monetary client-safe budget health (zero internal cost/margin/expense/runway keys).
    const budgetHealth: ProjectPortalStatusDraftBudgetHealth | undefined = budgetSummary.hasBudget
      ? {
          burnPct: budgetSummary.burnPct,
          hoursBurnPct: budgetSummary.hoursBurnPct,
          budgetHours: budgetSummary.budgetHours,
          hoursUsed: budgetSummary.hoursUsed,
          status: budgetSummary.status,
        }
      : undefined;

    const taskRow = portalTaskRes.rows[0];
    const portalTask = taskRow
      ? {
          title: taskRow.title && taskRow.title.trim().length > 0 ? taskRow.title : null,
          summary: taskRow.summary,
          status: taskRow.status,
          dueDay: taskRow.due_day,
        }
      : null;

    return {
      projectId: project.id,
      portalLinkId: link.id,
      projectName: project.name,
      portalLabel: link.label,
      todayVn: meta.todayVn,
      aiAllowed: ctx.role !== 'viewer',
      aiStopped: meta.aiStopped,
      aiBudgetSpent: meta.aiBudgetSpent,
      feedback: {
        id: feedbackRow.id,
        verdict: feedbackRow.verdict as ProjectPortalFeedbackVerdict,
        authorName: feedbackRow.author_name,
        body: feedbackRow.body,
        tainted: true as const,
        resolutionStatus: feedbackRow.resolution_status as ProjectPortalFeedbackResolutionStatus,
      },
      portalTask,
      linkedRevisionTaskStatus: linkedRevisionRes.rows[0]?.status ?? null,
      milestones: milestonesRes.rows.map((r) => ({
        name: r.name,
        status: r.status,
        targetDate: r.target_date,
        totalTasks: Number(r.total_tasks ?? 0),
        doneTasks: Number(r.done_tasks ?? 0),
        progressPct: Number(r.progress_pct ?? 0),
      })),
      deliverableFilenames: deliverablesRes.rows.map((r) => r.filename),
      ...(budgetHealth ? { budgetHealth } : {}),
    };
  },
});

export const projectPortalQueries = [
  projectPortalLinkList,
  projectPortalFeedbackList,
  projectPortalStatusDraftSource,
  projectPortalFeedbackDigestSource,
  projectPortalFeedbackReplyDraftSource,
  ...projectPortalDocRequestQueries,
  ...projectPortalDocReminderQueries,
  ...projectPortalCsatQueries,
] as const;
