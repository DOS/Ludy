// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 42B Slice 1 (#12670): Project Punch List / Snag List,
// Site Verification Photos, and Client Handover Sign-Off commands and queries.
// Every state write runs through Runtime.execute() with canonical lock order
// (project -> project_punch_items -> project_punch_item_photos / project_handovers),
// strict RBAC, open-critical handover readiness validation, and signed-handover immutability.
import { sql } from 'kysely';
import {
  PROJECT_PUNCH_ITEM_PHOTOS_MAX_PER_ITEM,
  auditValue,
  tableWrite,
  zProjectHandoverCreateInput,
  zProjectHandoverDeleteInput,
  zProjectHandoverGetInput,
  zProjectHandoverListInput,
  zProjectHandoverMarkReadyInput,
  zProjectHandoverSignInput,
  zProjectHandoverUpdateInput,
  zProjectHandoverVoidInput,
  zProjectPunchItemCreateInput,
  zProjectPunchItemDeleteInput,
  zProjectPunchItemGetInput,
  zProjectPunchItemListInput,
  zProjectPunchItemPhotoAttachInput,
  zProjectPunchItemPhotoDeleteInput,
  zProjectPunchItemPhotoDownloadMetaInput,
  zProjectPunchItemTransitionInput,
  zProjectPunchItemUpdateInput,
  zProjectPunchListSummaryInput,
  type ProjectHandoverDeleteResult,
  type ProjectHandoverDetail,
  type ProjectHandoverListResult,
  type ProjectHandoverMutateResult,
  type ProjectHandoverStatusContract,
  type ProjectHandoverView,
  type ProjectPunchItemDeleteResult,
  type ProjectPunchItemDetail,
  type ProjectPunchItemListResult,
  type ProjectPunchItemMutateResult,
  type ProjectPunchItemPhotoAllowedMime,
  type ProjectPunchItemPhotoDeleteResult,
  type ProjectPunchItemPhotoItem,
  type ProjectPunchItemPhotoKindContract,
  type ProjectPunchItemPhotoMutateResult,
  type ProjectPunchItemSeverityContract,
  type ProjectPunchItemStatusContract,
  type ProjectPunchItemView,
  type ProjectPunchListSummary,
  type ProjectPunchListSummaryResult,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import { toDateString, toIso } from './expenses.ts';
import { projectsManifest } from './manifest.ts';
import {
  READERS,
  WRITERS,
  assertCanManage,
  assertNotArchived,
  canManageProject,
  loadProject,
  memberProfilesMap,
  ownerDisplayName,
  userOf,
  type MemberProfile,
  type ProjectRow,
  type Trx,
} from './shared.ts';

const TABLES = projectsManifest.tables;
const PUNCH_COLS = TABLES.ludy_projects.project_punch_items;
const PHOTO_COLS = TABLES.ludy_projects.project_punch_item_photos;
const HANDOVER_COLS = TABLES.ludy_projects.project_handovers;

const TERMINAL_UNSUCCESSFUL_ENVELOPE_STATUSES = new Set(['declined', 'voided', 'expired']);

const ALLOWED_PUNCH_TRANSITIONS: Record<
  ProjectPunchItemStatusContract,
  readonly ProjectPunchItemStatusContract[]
> = {
  open: ['in_progress', 'ready_for_verify', 'waived'],
  in_progress: ['open', 'ready_for_verify', 'waived'],
  ready_for_verify: ['in_progress', 'verified', 'waived'],
  verified: ['open'],
  waived: ['open'],
};

const projectTarget = (input: { projectId: string }) => ({
  type: 'projects.project',
  id: input.projectId,
});

const punchItemNotFound = () =>
  new DomainError('PROJECT_PUNCH_ITEM_NOT_FOUND', 404, 'Không tìm thấy hạng mục lỗi cần khắc phục này trong dự án');

const punchItemPhotoNotFound = () =>
  new DomainError('PROJECT_PUNCH_ITEM_PHOTO_NOT_FOUND', 404, 'Không tìm thấy ảnh nghiệm thu của hạng mục này');

const handoverNotFound = () =>
  new DomainError('PROJECT_HANDOVER_NOT_FOUND', 404, 'Không tìm thấy biên bản bàn giao này trong dự án');

function isPgErrorCode(err: unknown, code: string): boolean {
  if (!err || typeof err !== 'object') return false;
  if ((err as { code?: unknown }).code === code) return true;
  const cause = (err as { cause?: unknown }).cause;
  return Boolean(cause && typeof cause === 'object' && (cause as { code?: unknown }).code === code);
}

function nextMonotonicTimestamp(now: Date, previous: Date | string): Date {
  const prevMs = new Date(previous).getTime();
  return new Date(Math.max(now.getTime(), prevMs + 1));
}

function assertExpectedUpdatedAt(
  actual: Date | string,
  expected: string | undefined,
  code: 'PROJECT_PUNCH_ITEM_STALE' | 'PROJECT_HANDOVER_STALE',
): void {
  if (expected === undefined) return;
  if (toIso(actual) !== expected) {
    if (code === 'PROJECT_PUNCH_ITEM_STALE') {
      throw new DomainError(
        'PROJECT_PUNCH_ITEM_STALE',
        409,
        'Dữ liệu vừa được cập nhật bởi người khác, vui lòng tải lại trước khi lưu',
      );
    }
    throw new DomainError(
      'PROJECT_HANDOVER_STALE',
      409,
      'Dữ liệu vừa được cập nhật bởi người khác, vui lòng tải lại trước khi lưu',
    );
  }
}

function escapeIlike(term: string): string {
  return term.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function todayVietnamDate(now: Date): string {
  const vnMs = now.getTime() + 7 * 60 * 60 * 1000;
  return new Date(vnMs).toISOString().slice(0, 10);
}

async function isSignModuleActive(
  ctx: Pick<QueryContext, 'installed' | 'appEnabled'>,
): Promise<boolean> {
  if (!ctx.installed('sign')) return false;
  if (ctx.appEnabled && !(await ctx.appEnabled('sign'))) return false;
  return true;
}

interface SignEnvelopeLookupResult {
  envelope: {
    id: string;
    status: string;
    sourceKind: string | null;
    sourceId: string | null;
  };
}

async function validateOptionalSignEnvelope(
  ctx: CommandContext,
  project: Pick<ProjectRow, 'id' | 'visibility'>,
  signEnvelopeId: string | null | undefined,
  requireCompleted = false,
): Promise<void> {
  if (!signEnvelopeId) return;
  if (project.visibility === 'private') {
    throw new DomainError(
      'PROJECT_HANDOVER_PRIVATE_ESIGN_FORBIDDEN',
      422,
      'Dự án riêng tư không gắn hồ sơ eSign chia sẻ cho biên bản bàn giao',
    );
  }
  if (!(await isSignModuleActive(ctx))) {
    throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Ludy eSign chưa được bật cho công ty này', {
      module: 'sign',
    });
  }
  let lookup: Awaited<ReturnType<CommandContext['query']>>;
  try {
    lookup = await ctx.query<SignEnvelopeLookupResult>('sign.envelope.get', {
      envelopeId: signEnvelopeId,
    });
  } catch (err) {
    if (err instanceof DomainError && err.status === 404) {
      throw new DomainError(
        'PROJECT_HANDOVER_SIGN_ENVELOPE_NOT_FOUND',
        404,
        'Không tìm thấy hồ sơ eSign này trong công ty',
      );
    }
    throw err;
  }
  if (lookup.status !== 'ok') {
    throw new DomainError(
      'PROJECT_HANDOVER_SIGN_ENVELOPE_NOT_FOUND',
      404,
      'Không tìm thấy hồ sơ eSign này trong công ty',
    );
  }
  const envelope = (lookup.value as SignEnvelopeLookupResult).envelope;
  if (envelope.sourceKind !== 'project_acceptance' || envelope.sourceId !== project.id) {
    throw new DomainError(
      'PROJECT_HANDOVER_SIGN_ENVELOPE_INVALID',
      422,
      'Hồ sơ eSign không thuộc dự án này hoặc không có loại nguồn nghiệm thu dự án',
    );
  }
  if (requireCompleted) {
    if (envelope.status !== 'completed') {
      throw new DomainError(
        'PROJECT_HANDOVER_SIGN_ENVELOPE_INVALID',
        422,
        'Hồ sơ eSign đính kèm phải ở trạng thái đã hoàn tất ký trước khi xác nhận ký biên bản bàn giao',
      );
    }
    return;
  }
  if (TERMINAL_UNSUCCESSFUL_ENVELOPE_STATUSES.has(envelope.status)) {
    throw new DomainError(
      'PROJECT_HANDOVER_SIGN_ENVELOPE_INVALID',
      422,
      'Không thể gắn hồ sơ eSign đã bị từ chối, hủy hoặc hết hạn vào biên bản bàn giao',
    );
  }
}

async function validatePunchItemLinks(
  trx: Trx,
  orgId: string,
  projectId: string,
  links: {
    assigneeMemberId?: string | null | undefined;
    subcontractId?: string | null | undefined;
    taskId?: string | null | undefined;
  },
): Promise<void> {
  if (links.assigneeMemberId) {
    const member = await trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('user_id')
      .where('org_id', '=', orgId)
      .where('user_id', '=', links.assigneeMemberId)
      .limit(1)
      .executeTakeFirst();
    if (!member) {
      throw new DomainError(
        'PROJECT_PUNCH_ITEM_ASSIGNEE_NOT_FOUND',
        422,
        'Người phụ trách không thuộc công ty này',
      );
    }
  }
  if (links.subcontractId) {
    const sub = await trx
      .selectFrom('ludy_projects.project_subcontract')
      .select('id')
      .where('org_id', '=', orgId)
      .where('project_id', '=', projectId)
      .where('id', '=', links.subcontractId)
      .limit(1)
      .executeTakeFirst();
    if (!sub) {
      throw new DomainError(
        'PROJECT_PUNCH_ITEM_SUBCONTRACT_NOT_FOUND',
        422,
        'Gói thầu phụ không thuộc dự án này',
      );
    }
  }
  if (links.taskId) {
    const task = await trx
      .selectFrom('ludy_projects.project_task')
      .select('task_id')
      .where('org_id', '=', orgId)
      .where('project_id', '=', projectId)
      .where('task_id', '=', links.taskId)
      .limit(1)
      .executeTakeFirst();
    if (!task) {
      throw new DomainError(
        'PROJECT_PUNCH_ITEM_TASK_NOT_FOUND',
        422,
        'Công việc liên kết không thuộc dự án này',
      );
    }
  }
}

async function nextAutoCode(
  trx: Trx,
  orgId: string,
  projectId: string,
  table: 'project_punch_items' | 'project_handovers',
  prefix: 'PL' | 'HO',
): Promise<string> {
  const { rows } =
    table === 'project_punch_items'
      ? await sql<{ max_no: string | null }>`
          SELECT MAX(substring(code FROM '^PL-([0-9]{1,9})$')::integer)::text AS max_no
          FROM ludy_projects.project_punch_items
          WHERE org_id = ${orgId}::uuid
            AND project_id = ${projectId}::uuid
            AND code ~ '^PL-[0-9]{1,9}$'`.execute(trx)
      : await sql<{ max_no: string | null }>`
          SELECT MAX(substring(handover_number FROM '^HO-([0-9]{1,9})$')::integer)::text AS max_no
          FROM ludy_projects.project_handovers
          WHERE org_id = ${orgId}::uuid
            AND project_id = ${projectId}::uuid
            AND handover_number ~ '^HO-[0-9]{1,9}$'`.execute(trx);
  const next = Number(rows[0]?.max_no ?? 0) + 1;
  return `${prefix}-${String(next).padStart(3, '0')}`;
}

// ---------------------------------------------------------------------------
// Raw rows & hydrators
// ---------------------------------------------------------------------------

interface RawPunchItemRow {
  id: string;
  project_id: string;
  code: string;
  title: string;
  description: string;
  location: string;
  severity: ProjectPunchItemSeverityContract;
  status: ProjectPunchItemStatusContract;
  assignee_member_id: string | null;
  subcontract_id: string | null;
  task_id: string | null;
  due_date: Date | string | null;
  verified_by: string | null;
  verified_at: Date | string | null;
  resolution_note: string;
  tainted: boolean;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RawPunchPhotoRow {
  id: string;
  project_id: string;
  punch_item_id: string;
  kind: ProjectPunchItemPhotoKindContract;
  storage_key: string;
  caption: string;
  filename: string;
  content_type: ProjectPunchItemPhotoAllowedMime | null;
  size_bytes: string | number | null;
  sha256: string | null;
  created_by: string;
  created_at: Date | string;
}

interface RawHandoverRow {
  id: string;
  project_id: string;
  handover_number: string;
  title: string;
  handover_date: Date | string;
  status: ProjectHandoverStatusContract;
  scope_summary: string;
  client_name: string;
  client_contact: string;
  signed_by_client_name: string | null;
  signed_at: Date | string | null;
  sign_envelope_id: string | null;
  portal_visible: boolean;
  open_critical_acknowledged: boolean;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
}

const PUNCH_SELECT_COLS = [
  'id',
  'project_id',
  'code',
  'title',
  'description',
  'location',
  'severity',
  'status',
  'assignee_member_id',
  'subcontract_id',
  'task_id',
  'due_date',
  'verified_by',
  'verified_at',
  'resolution_note',
  'tainted',
  'created_by',
  'created_at',
  'updated_at',
] as const;

const PHOTO_SELECT_COLS = [
  'id',
  'project_id',
  'punch_item_id',
  'kind',
  'storage_key',
  'caption',
  'filename',
  'content_type',
  'size_bytes',
  'sha256',
  'created_by',
  'created_at',
] as const;

const HANDOVER_SELECT_COLS = [
  'id',
  'project_id',
  'handover_number',
  'title',
  'handover_date',
  'status',
  'scope_summary',
  'client_name',
  'client_contact',
  'signed_by_client_name',
  'signed_at',
  'sign_envelope_id',
  'portal_visible',
  'open_critical_acknowledged',
  'created_by',
  'created_at',
  'updated_at',
] as const;

interface SubcontractBrief {
  code: string;
  title: string;
}

function hydratePunchItem(
  row: RawPunchItemRow,
  photoCount: number,
  profiles: ReadonlyMap<string, MemberProfile>,
  subcontracts: ReadonlyMap<string, SubcontractBrief>,
): ProjectPunchItemView {
  const sub = row.subcontract_id ? subcontracts.get(row.subcontract_id) ?? null : null;
  return {
    id: row.id,
    projectId: row.project_id,
    code: row.code,
    title: row.title,
    description: row.description,
    location: row.location,
    severity: row.severity,
    status: row.status,
    assigneeMemberId: row.assignee_member_id,
    assigneeMemberName: ownerDisplayName(profiles, row.assignee_member_id),
    subcontractId: row.subcontract_id,
    subcontractCode: sub?.code ?? null,
    subcontractTitle: sub?.title ?? null,
    taskId: row.task_id,
    dueDate: row.due_date ? toDateString(row.due_date) : null,
    verifiedBy: row.verified_by,
    verifiedByName: ownerDisplayName(profiles, row.verified_by),
    verifiedAt: row.verified_at ? toIso(row.verified_at) : null,
    resolutionNote: row.resolution_note,
    tainted: Boolean(row.tainted),
    photoCount,
    createdBy: row.created_by,
    createdByName: ownerDisplayName(profiles, row.created_by),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function hydratePunchPhoto(
  row: RawPunchPhotoRow,
  profiles: ReadonlyMap<string, MemberProfile>,
): ProjectPunchItemPhotoItem {
  return {
    id: row.id,
    projectId: row.project_id,
    punchItemId: row.punch_item_id,
    kind: row.kind,
    storageKey: row.storage_key,
    caption: row.caption,
    filename: row.filename,
    contentType: row.content_type,
    sizeBytes: row.size_bytes !== null ? Number(row.size_bytes) : null,
    sha256: row.sha256,
    createdBy: row.created_by,
    createdByName: ownerDisplayName(profiles, row.created_by),
    createdAt: toIso(row.created_at),
  };
}

function hydrateHandover(
  row: RawHandoverRow,
  profiles: ReadonlyMap<string, MemberProfile>,
): ProjectHandoverView {
  return {
    id: row.id,
    projectId: row.project_id,
    handoverNumber: row.handover_number,
    title: row.title,
    handoverDate: toDateString(row.handover_date),
    status: row.status,
    scopeSummary: row.scope_summary,
    clientName: row.client_name,
    clientContact: row.client_contact,
    signedByClientName: row.signed_by_client_name,
    signedAt: row.signed_at ? toIso(row.signed_at) : null,
    signEnvelopeId: row.sign_envelope_id,
    portalVisible: Boolean(row.portal_visible),
    openCriticalAcknowledged: Boolean(row.open_critical_acknowledged),
    createdBy: row.created_by,
    createdByName: ownerDisplayName(profiles, row.created_by),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

async function loadPhotoCountsByItemIds(
  trx: Trx,
  orgId: string,
  projectId: string,
  itemIds: readonly string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (itemIds.length === 0) return counts;
  const rows = await trx
    .selectFrom('ludy_projects.project_punch_item_photos')
    .select(['punch_item_id', ({ fn }) => fn.countAll<string>().as('n')])
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('punch_item_id', 'in', [...itemIds])
    .groupBy('punch_item_id')
    .execute();
  for (const r of rows) {
    counts.set(r.punch_item_id, Number(r.n));
  }
  return counts;
}

async function loadSubcontractBriefs(
  trx: Trx,
  orgId: string,
  projectId: string,
  subcontractIds: readonly string[],
): Promise<Map<string, SubcontractBrief>> {
  const map = new Map<string, SubcontractBrief>();
  const unique = [...new Set(subcontractIds)];
  if (unique.length === 0) return map;
  const rows = await trx
    .selectFrom('ludy_projects.project_subcontract')
    .select(['id', 'code', 'title'])
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('id', 'in', unique)
    .execute();
  for (const r of rows) {
    map.set(r.id, { code: r.code, title: r.title });
  }
  return map;
}

export async function loadProjectPunchListSummary(
  trx: Trx,
  orgId: string,
  projectId: string,
  now: Date = new Date(),
): Promise<ProjectPunchListSummary> {
  const todayVn = todayVietnamDate(now);
  const { rows } = await sql<{
    total: string;
    open_count: string;
    in_progress_count: string;
    ready_for_verify_count: string;
    verified_count: string;
    waived_count: string;
    open_critical_count: string;
    open_major_count: string;
    open_minor_count: string;
    overdue_count: string;
  }>`
    SELECT
      pg_catalog.count(*)::text AS total,
      pg_catalog.count(*) FILTER (WHERE status = 'open')::text AS open_count,
      pg_catalog.count(*) FILTER (WHERE status = 'in_progress')::text AS in_progress_count,
      pg_catalog.count(*) FILTER (WHERE status = 'ready_for_verify')::text AS ready_for_verify_count,
      pg_catalog.count(*) FILTER (WHERE status = 'verified')::text AS verified_count,
      pg_catalog.count(*) FILTER (WHERE status = 'waived')::text AS waived_count,
      pg_catalog.count(*) FILTER (
        WHERE severity = 'critical' AND status IN ('open', 'in_progress', 'ready_for_verify')
      )::text AS open_critical_count,
      pg_catalog.count(*) FILTER (
        WHERE severity = 'major' AND status IN ('open', 'in_progress', 'ready_for_verify')
      )::text AS open_major_count,
      pg_catalog.count(*) FILTER (
        WHERE severity = 'minor' AND status IN ('open', 'in_progress', 'ready_for_verify')
      )::text AS open_minor_count,
      pg_catalog.count(*) FILTER (
        WHERE status IN ('open', 'in_progress', 'ready_for_verify')
          AND due_date IS NOT NULL
          AND due_date < ${todayVn}::date
      )::text AS overdue_count
    FROM ludy_projects.project_punch_items
    WHERE org_id = ${orgId}::uuid
      AND project_id = ${projectId}::uuid`.execute(trx);
  const r = rows[0];
  const openCriticalCount = Number(r?.open_critical_count ?? 0);
  return {
    projectId,
    total: Number(r?.total ?? 0),
    openCount: Number(r?.open_count ?? 0),
    inProgressCount: Number(r?.in_progress_count ?? 0),
    readyForVerifyCount: Number(r?.ready_for_verify_count ?? 0),
    verifiedCount: Number(r?.verified_count ?? 0),
    waivedCount: Number(r?.waived_count ?? 0),
    openCriticalCount,
    openMajorCount: Number(r?.open_major_count ?? 0),
    openMinorCount: Number(r?.open_minor_count ?? 0),
    overdueCount: Number(r?.overdue_count ?? 0),
    readyForHandover: openCriticalCount === 0,
  };
}

async function hydratePunchItemsBatch(
  trx: Trx,
  orgId: string,
  projectId: string,
  rows: readonly RawPunchItemRow[],
): Promise<ProjectPunchItemView[]> {
  if (rows.length === 0) return [];
  const itemIds = rows.map((r) => r.id);
  const userIds: string[] = [];
  const subcontractIds: string[] = [];
  for (const r of rows) {
    userIds.push(r.created_by);
    if (r.assignee_member_id) userIds.push(r.assignee_member_id);
    if (r.verified_by) userIds.push(r.verified_by);
    if (r.subcontract_id) subcontractIds.push(r.subcontract_id);
  }
  const [photoCounts, profiles, subcontracts] = await Promise.all([
    loadPhotoCountsByItemIds(trx, orgId, projectId, itemIds),
    memberProfilesMap(trx, userIds),
    loadSubcontractBriefs(trx, orgId, projectId, subcontractIds),
  ]);
  return rows.map((r) => hydratePunchItem(r, photoCounts.get(r.id) ?? 0, profiles, subcontracts));
}

// ---------------------------------------------------------------------------
// Punch Item Queries
// ---------------------------------------------------------------------------

export const projectPunchItemList = defineQuery({
  name: 'projects.punch_item.list',
  input: zProjectPunchItemListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectPunchItemListResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);

    let q = ctx.trx
      .selectFrom('ludy_projects.project_punch_items')
      .select(PUNCH_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id);

    if (input.status) q = q.where('status', '=', input.status);
    if (input.severity) q = q.where('severity', '=', input.severity);
    if (input.subcontractId) q = q.where('subcontract_id', '=', input.subcontractId);
    if (input.assigneeMemberId) q = q.where('assignee_member_id', '=', input.assigneeMemberId);
    if (input.search && input.search.length > 0) {
      const pattern = `%${escapeIlike(input.search)}%`;
      q = q.where((eb) =>
        eb.or([
          eb('code', 'ilike', pattern),
          eb('title', 'ilike', pattern),
          eb('location', 'ilike', pattern),
        ]),
      );
    }

    const [rows, summary] = await Promise.all([
      q
        .orderBy('updated_at', 'desc')
        .orderBy('id', 'desc')
        .limit(input.limit)
        .execute() as Promise<RawPunchItemRow[]>,
      loadProjectPunchListSummary(ctx.trx, ctx.orgId, project.id),
    ]);

    const items = await hydratePunchItemsBatch(ctx.trx, ctx.orgId, project.id, rows);
    return {
      projectId: project.id,
      items,
      summary,
      canManage: canManageProject(ctx.role, userId, project.owner_user_id) && project.status !== 'archived',
    };
  },
});

export const projectPunchItemGet = defineQuery({
  name: 'projects.punch_item.get',
  input: zProjectPunchItemGetInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectPunchItemDetail> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);

    const row = (await ctx.trx
      .selectFrom('ludy_projects.project_punch_items')
      .select(PUNCH_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.punchItemId)
      .executeTakeFirst()) as RawPunchItemRow | undefined;
    if (!row) throw punchItemNotFound();

    const photoRows = (await ctx.trx
      .selectFrom('ludy_projects.project_punch_item_photos')
      .select(PHOTO_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('punch_item_id', '=', row.id)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(PROJECT_PUNCH_ITEM_PHOTOS_MAX_PER_ITEM)
      .execute()) as RawPunchPhotoRow[];

    const userIds: string[] = [row.created_by, ...photoRows.map((p) => p.created_by)];
    if (row.assignee_member_id) userIds.push(row.assignee_member_id);
    if (row.verified_by) userIds.push(row.verified_by);
    const [profiles, subcontracts] = await Promise.all([
      memberProfilesMap(ctx.trx, userIds),
      row.subcontract_id
        ? loadSubcontractBriefs(ctx.trx, ctx.orgId, project.id, [row.subcontract_id])
        : Promise.resolve(new Map<string, SubcontractBrief>()),
    ]);

    const canManage =
      canManageProject(ctx.role, userId, project.owner_user_id) && project.status !== 'archived';
    const canEdit =
      project.status !== 'archived' &&
      ctx.role !== 'viewer' &&
      row.status !== 'verified' &&
      row.status !== 'waived';

    return {
      item: hydratePunchItem(row, photoRows.length, profiles, subcontracts),
      photos: photoRows.map((p) => hydratePunchPhoto(p, profiles)),
      canEdit,
      canManage,
    };
  },
});

export interface ProjectPunchItemPhotoDownloadMeta {
  photoId: string;
  projectId: string;
  punchItemId: string;
  filename: string;
  contentType: ProjectPunchItemPhotoAllowedMime;
  sizeBytes: number;
  sha256: string;
  storageKey: string;
}

export const projectPunchItemPhotoDownloadMeta = defineQuery({
  name: 'projects.punch_item.photo_download_meta',
  input: zProjectPunchItemPhotoDownloadMetaInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectPunchItemPhotoDownloadMeta> => {
    userOf(ctx.actor);
    const row = (await ctx.trx
      .selectFrom('ludy_projects.project_punch_item_photos')
      .select([
        'id',
        'project_id',
        'punch_item_id',
        'filename',
        'content_type',
        'size_bytes',
        'sha256',
        'storage_key',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.photoId)
      .executeTakeFirst()) as
      | {
          id: string;
          project_id: string;
          punch_item_id: string;
          filename: string;
          content_type: ProjectPunchItemPhotoAllowedMime | null;
          size_bytes: string | number | null;
          sha256: string | null;
          storage_key: string;
        }
      | undefined;
    if (!row || !row.content_type || row.size_bytes === null || !row.sha256) {
      throw punchItemPhotoNotFound();
    }

    // Ensure caller can view the parent project (enforces non-template and visibility).
    await loadProject(ctx.trx, ctx.orgId, row.project_id, false);

    return {
      photoId: row.id,
      projectId: row.project_id,
      punchItemId: row.punch_item_id,
      filename: row.filename || 'anh-nghiem-thu.jpg',
      contentType: row.content_type,
      sizeBytes: Number(row.size_bytes),
      sha256: row.sha256,
      storageKey: row.storage_key,
    };
  },
});

export const projectPunchListSummary = defineQuery({
  name: 'projects.punch_item.summary',
  input: zProjectPunchListSummaryInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectPunchListSummaryResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const summary = await loadProjectPunchListSummary(ctx.trx, ctx.orgId, project.id);
    return {
      summary,
      canManage: canManageProject(ctx.role, userId, project.owner_user_id) && project.status !== 'archived',
    };
  },
});

// ---------------------------------------------------------------------------
// Punch Item & Photo Commands
// ---------------------------------------------------------------------------

export const projectPunchItemCreate = defineCommand({
  name: 'projects.punch_item.create',
  input: zProjectPunchItemCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_punch_items', [
      'org_id',
      'project_id',
      'code',
      'title',
      'description',
      'location',
      'severity',
      'status',
      'assignee_member_id',
      'subcontract_id',
      'task_id',
      'due_date',
      'verified_by',
      'verified_at',
      'resolution_note',
      'tainted',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectPunchItemMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    await validatePunchItemLinks(ctx.trx, ctx.orgId, project.id, {
      assigneeMemberId: input.assigneeMemberId,
      subcontractId: input.subcontractId,
      taskId: input.taskId,
    });

    const code =
      input.code ??
      (await nextAutoCode(ctx.trx, ctx.orgId, project.id, 'project_punch_items', 'PL'));

    let row: RawPunchItemRow;
    try {
      row = (await ctx.trx
        .insertInto('ludy_projects.project_punch_items')
        .values({
          org_id: ctx.orgId,
          project_id: project.id,
          code,
          title: input.title,
          description: input.description,
          location: input.location,
          severity: input.severity,
          status: 'open',
          assignee_member_id: input.assigneeMemberId ?? null,
          subcontract_id: input.subcontractId ?? null,
          task_id: input.taskId ?? null,
          due_date: input.dueDate ?? null,
          verified_by: null,
          verified_at: null,
          resolution_note: '',
          tainted: false,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(PUNCH_SELECT_COLS)
        .executeTakeFirstOrThrow()) as RawPunchItemRow;
    } catch (err) {
      if (isPgErrorCode(err, '23505')) {
        throw new DomainError(
          'PROJECT_PUNCH_ITEM_CODE_EXISTS',
          409,
          'Mã hạng mục lỗi này đã tồn tại trong dự án',
        );
      }
      throw err;
    }

    const [[item], summary] = await Promise.all([
      hydratePunchItemsBatch(ctx.trx, ctx.orgId, project.id, [row]),
      loadProjectPunchListSummary(ctx.trx, ctx.orgId, project.id, ctx.now),
    ]);

    ctx.audit({
      projectId: project.id,
      punchItemId: row.id,
      code: row.code,
      severity: row.severity,
      title: auditValue(PUNCH_COLS, 'title', row.title),
    });
    await ctx.emit('projects.punch_item.created', {
      projectId: project.id,
      punchItemId: row.id,
      severity: row.severity,
    });

    return { item: item!, summary };
  },
});

export const projectPunchItemUpdate = defineCommand({
  name: 'projects.punch_item.update',
  input: zProjectPunchItemUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_punch_items', [
      'code',
      'title',
      'description',
      'location',
      'severity',
      'assignee_member_id',
      'subcontract_id',
      'task_id',
      'due_date',
      'resolution_note',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectPunchItemMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_punch_items')
      .select(PUNCH_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.punchItemId)
      .forUpdate()
      .executeTakeFirst()) as RawPunchItemRow | undefined;
    if (!existing) throw punchItemNotFound();

    assertExpectedUpdatedAt(existing.updated_at, input.expectedUpdatedAt, 'PROJECT_PUNCH_ITEM_STALE');

    if (existing.status === 'verified' || existing.status === 'waived') {
      throw new DomainError(
        'PROJECT_PUNCH_ITEM_LOCKED',
        409,
        'Hạng mục đã nghiệm thu hoặc đã miễn trừ không thể chỉnh sửa trực tiếp; hãy mở lại nếu cần cập nhật',
      );
    }

    if (
      existing.severity === 'critical' &&
      input.severity !== undefined &&
      input.severity !== 'critical'
    ) {
      assertCanManage(ctx, project, userId);
    }

    await validatePunchItemLinks(ctx.trx, ctx.orgId, project.id, {
      assigneeMemberId: input.assigneeMemberId,
      subcontractId: input.subcontractId,
      taskId: input.taskId,
    });

    const patch: {
      code?: string;
      title?: string;
      description?: string;
      location?: string;
      severity?: ProjectPunchItemSeverityContract;
      assignee_member_id?: string | null;
      subcontract_id?: string | null;
      task_id?: string | null;
      due_date?: string | null;
      resolution_note?: string;
      updated_at: Date;
    } = {
      updated_at: nextMonotonicTimestamp(ctx.now, existing.updated_at),
    };

    if (input.code !== undefined) patch.code = input.code;
    if (input.title !== undefined) patch.title = input.title;
    if (input.description !== undefined) patch.description = input.description;
    if (input.location !== undefined) patch.location = input.location;
    if (input.severity !== undefined) patch.severity = input.severity;
    if (input.assigneeMemberId !== undefined) patch.assignee_member_id = input.assigneeMemberId;
    if (input.subcontractId !== undefined) patch.subcontract_id = input.subcontractId;
    if (input.taskId !== undefined) patch.task_id = input.taskId;
    if (input.dueDate !== undefined) patch.due_date = input.dueDate;
    if (input.resolutionNote !== undefined) patch.resolution_note = input.resolutionNote;

    if (Object.keys(patch).length <= 1) {
      throw new DomainError('VALIDATION', 422, 'Cần chọn ít nhất một trường để cập nhật hạng mục lỗi');
    }

    let updated: RawPunchItemRow;
    try {
      updated = (await ctx.trx
        .updateTable('ludy_projects.project_punch_items')
        .set(patch)
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', existing.id)
        .returning(PUNCH_SELECT_COLS)
        .executeTakeFirstOrThrow()) as RawPunchItemRow;
    } catch (err) {
      if (isPgErrorCode(err, '23505')) {
        throw new DomainError(
          'PROJECT_PUNCH_ITEM_CODE_EXISTS',
          409,
          'Mã hạng mục lỗi này đã tồn tại trong dự án',
        );
      }
      throw err;
    }

    const [[item], summary] = await Promise.all([
      hydratePunchItemsBatch(ctx.trx, ctx.orgId, project.id, [updated]),
      loadProjectPunchListSummary(ctx.trx, ctx.orgId, project.id, ctx.now),
    ]);

    ctx.audit({
      projectId: project.id,
      punchItemId: updated.id,
      code: updated.code,
      severity: updated.severity,
      title: auditValue(PUNCH_COLS, 'title', updated.title),
    });
    await ctx.emit('projects.punch_item.updated', {
      projectId: project.id,
      punchItemId: updated.id,
    });

    return { item: item!, summary };
  },
});

export const projectPunchItemTransition = defineCommand({
  name: 'projects.punch_item.transition',
  input: zProjectPunchItemTransitionInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_punch_items', [
      'status',
      'verified_by',
      'verified_at',
      'resolution_note',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectPunchItemMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_punch_items')
      .select(PUNCH_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.punchItemId)
      .forUpdate()
      .executeTakeFirst()) as RawPunchItemRow | undefined;
    if (!existing) throw punchItemNotFound();

    assertExpectedUpdatedAt(existing.updated_at, input.expectedUpdatedAt, 'PROJECT_PUNCH_ITEM_STALE');

    const allowedNext = ALLOWED_PUNCH_TRANSITIONS[existing.status];
    if (!allowedNext.includes(input.status)) {
      throw new DomainError(
        'PROJECT_PUNCH_ITEM_INVALID_TRANSITION',
        409,
        'Không thể chuyển hạng mục lỗi sang trạng thái yêu cầu từ trạng thái hiện tại',
      );
    }

    const requiresManager =
      input.status === 'verified' ||
      input.status === 'waived' ||
      existing.status === 'verified' ||
      existing.status === 'waived';
    if (requiresManager) {
      assertCanManage(ctx, project, userId);
    }

    const closing = input.status === 'verified' || input.status === 'waived';
    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_punch_items')
      .set({
        status: input.status,
        verified_by: closing ? userId : null,
        verified_at: closing ? ctx.now : null,
        ...(input.resolutionNote !== undefined ? { resolution_note: input.resolutionNote } : {}),
        updated_at: nextMonotonicTimestamp(ctx.now, existing.updated_at),
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(PUNCH_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawPunchItemRow;

    const [[item], summary] = await Promise.all([
      hydratePunchItemsBatch(ctx.trx, ctx.orgId, project.id, [updated]),
      loadProjectPunchListSummary(ctx.trx, ctx.orgId, project.id, ctx.now),
    ]);

    ctx.audit({
      projectId: project.id,
      punchItemId: updated.id,
      code: updated.code,
      previousStatus: existing.status,
      status: updated.status,
      resolutionNote: auditValue(PUNCH_COLS, 'resolution_note', updated.resolution_note),
    });
    await ctx.emit('projects.punch_item.transitioned', {
      projectId: project.id,
      punchItemId: updated.id,
      previousStatus: existing.status,
      status: updated.status,
    });

    return { item: item!, summary };
  },
});

export const projectPunchItemDelete = defineCommand({
  name: 'projects.punch_item.delete',
  input: zProjectPunchItemDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_punch_items', ['org_id', 'project_id', 'id']),
    tableWrite(TABLES, 'ludy_projects', 'project_punch_item_photos', [
      'org_id',
      'project_id',
      'punch_item_id',
      'id',
    ]),
    // AFTER DELETE trigger project_punch_item_photos_enqueue_blob_cleanup enqueues doomed storage keys.
    tableWrite(TABLES, 'ludy_projects', 'task_attachment_blob_cleanup', [
      'org_id',
      'storage_key',
      'queued_at',
      'not_before',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectPunchItemDeleteResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_punch_items')
      .select(['id', 'code', 'title', 'severity', 'status', 'created_by'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.punchItemId)
      .forUpdate()
      .executeTakeFirst()) as
      | {
          id: string;
          code: string;
          title: string;
          severity: ProjectPunchItemSeverityContract;
          status: ProjectPunchItemStatusContract;
          created_by: string;
        }
      | undefined;
    if (!existing) throw punchItemNotFound();

    if (existing.status === 'verified') {
      throw new DomainError(
        'PROJECT_PUNCH_ITEM_LOCKED',
        409,
        'Không thể xóa hạng mục lỗi đã được nghiệm thu',
      );
    }
    if (
      existing.status === 'waived' ||
      existing.severity === 'critical' ||
      existing.created_by !== userId
    ) {
      assertCanManage(ctx, project, userId);
    }

    const photos = await ctx.trx
      .selectFrom('ludy_projects.project_punch_item_photos')
      .select(['id', 'storage_key', 'created_by'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('punch_item_id', '=', existing.id)
      .forUpdate()
      .execute();
    if (photos.some((p) => p.created_by !== userId)) {
      assertCanManage(ctx, project, userId);
    }

    const storageKeys = photos.map((p) => p.storage_key);

    await ctx.trx
      .deleteFrom('ludy_projects.project_punch_items')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .execute();

    const summary = await loadProjectPunchListSummary(ctx.trx, ctx.orgId, project.id, ctx.now);

    ctx.audit({
      projectId: project.id,
      punchItemId: existing.id,
      code: existing.code,
      title: auditValue(PUNCH_COLS, 'title', existing.title),
      photoCount: storageKeys.length,
    });
    await ctx.emit('projects.punch_item.deleted', {
      projectId: project.id,
      punchItemId: existing.id,
    });

    return {
      projectId: project.id,
      punchItemId: existing.id,
      deleted: true,
      storageKeys,
      summary,
    };
  },
});

export const projectPunchItemPhotoAttach = defineCommand({
  name: 'projects.punch_item.photo_attach',
  input: zProjectPunchItemPhotoAttachInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_punch_item_photos', [
      'org_id',
      'id',
      'project_id',
      'punch_item_id',
      'kind',
      'storage_key',
      'caption',
      'filename',
      'content_type',
      'size_bytes',
      'sha256',
      'created_by',
      'created_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_punch_items', ['updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectPunchItemPhotoMutateResult> => {
    const userId = userOf(ctx.actor);
    const expectedKey = `projects/${ctx.orgId}/${input.photoId}`;
    if (input.storageKey !== expectedKey) {
      throw new DomainError('INVALID', 400, 'Khóa lưu trữ ảnh nghiệm thu không hợp lệ');
    }

    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    const punchItem = (await ctx.trx
      .selectFrom('ludy_projects.project_punch_items')
      .select(['id', 'status', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.punchItemId)
      .forUpdate()
      .executeTakeFirst()) as
      | { id: string; status: ProjectPunchItemStatusContract; updated_at: Date | string }
      | undefined;
    if (!punchItem) throw punchItemNotFound();

    if (punchItem.status === 'verified' || punchItem.status === 'waived') {
      throw new DomainError(
        'PROJECT_PUNCH_ITEM_LOCKED',
        409,
        'Không thể thêm ảnh vào hạng mục đã nghiệm thu hoặc đã miễn trừ',
      );
    }

    const countRow = await ctx.trx
      .selectFrom('ludy_projects.project_punch_item_photos')
      .select(({ fn }) => fn.countAll<string>().as('n'))
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('punch_item_id', '=', punchItem.id)
      .executeTakeFirst();
    if (Number(countRow?.n ?? 0) >= PROJECT_PUNCH_ITEM_PHOTOS_MAX_PER_ITEM) {
      throw new DomainError(
        'PROJECT_PUNCH_ITEM_PHOTO_LIMIT',
        409,
        `Mỗi hạng mục lỗi chỉ đính kèm tối đa ${PROJECT_PUNCH_ITEM_PHOTOS_MAX_PER_ITEM} ảnh`,
      );
    }

    let row: RawPunchPhotoRow;
    try {
      row = (await ctx.trx
        .insertInto('ludy_projects.project_punch_item_photos')
        .values({
          org_id: ctx.orgId,
          id: input.photoId,
          project_id: project.id,
          punch_item_id: punchItem.id,
          kind: input.kind,
          storage_key: expectedKey,
          caption: input.caption,
          filename: input.filename,
          content_type: input.contentType ?? null,
          size_bytes: input.sizeBytes ?? null,
          sha256: input.sha256 ?? null,
          created_by: userId,
          created_at: ctx.now,
        })
        .returning(PHOTO_SELECT_COLS)
        .executeTakeFirstOrThrow()) as RawPunchPhotoRow;
    } catch (error) {
      if (isPgErrorCode(error, '23505')) {
        throw new DomainError('CONFLICT', 409, 'Ảnh nghiệm thu đã tồn tại');
      }
      throw error;
    }

    const insertedSizeBytes = row.size_bytes === null ? 0 : Number(row.size_bytes);
    if (input.storageReservationId !== undefined && insertedSizeBytes > 0) {
      await ctx.run('kernel.file.upload.release_reservation', {
        reservationId: input.storageReservationId.toLowerCase(),
        sizeBytes: insertedSizeBytes,
      });
    }

    await ctx.trx
      .updateTable('ludy_projects.project_punch_items')
      .set({ updated_at: nextMonotonicTimestamp(ctx.now, punchItem.updated_at) })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', punchItem.id)
      .execute();

    const profiles = await memberProfilesMap(ctx.trx, [userId]);

    ctx.audit({
      projectId: project.id,
      punchItemId: punchItem.id,
      photoId: row.id,
      kind: row.kind,
      filename: auditValue(PHOTO_COLS, 'filename', row.filename),
      caption: auditValue(PHOTO_COLS, 'caption', row.caption),
    });
    await ctx.emit('projects.punch_item.photo_attached', {
      projectId: project.id,
      punchItemId: punchItem.id,
      photoId: row.id,
      kind: row.kind,
    });

    return { photo: hydratePunchPhoto(row, profiles) };
  },
});

export const projectPunchItemPhotoDelete = defineCommand({
  name: 'projects.punch_item.photo_delete',
  input: zProjectPunchItemPhotoDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_punch_item_photos', [
      'org_id',
      'project_id',
      'punch_item_id',
      'id',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_punch_items', ['updated_at']),
    // AFTER DELETE trigger project_punch_item_photos_enqueue_blob_cleanup enqueues the doomed storage_key.
    tableWrite(TABLES, 'ludy_projects', 'task_attachment_blob_cleanup', [
      'org_id',
      'storage_key',
      'queued_at',
      'not_before',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectPunchItemPhotoDeleteResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    const punchItem = (await ctx.trx
      .selectFrom('ludy_projects.project_punch_items')
      .select(['id', 'status', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.punchItemId)
      .forUpdate()
      .executeTakeFirst()) as
      | { id: string; status: ProjectPunchItemStatusContract; updated_at: Date | string }
      | undefined;
    if (!punchItem) throw punchItemNotFound();

    if (punchItem.status === 'verified' || punchItem.status === 'waived') {
      throw new DomainError(
        'PROJECT_PUNCH_ITEM_LOCKED',
        409,
        'Không thể xóa ảnh của hạng mục đã nghiệm thu hoặc đã miễn trừ',
      );
    }

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_punch_item_photos')
      .select(['id', 'storage_key', 'filename', 'created_by'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('punch_item_id', '=', punchItem.id)
      .where('id', '=', input.photoId)
      .forUpdate()
      .executeTakeFirst()) as
      | { id: string; storage_key: string; filename: string; created_by: string }
      | undefined;
    if (!existing) throw punchItemPhotoNotFound();

    if (existing.created_by !== userId) {
      assertCanManage(ctx, project, userId);
    }

    await ctx.trx
      .deleteFrom('ludy_projects.project_punch_item_photos')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('punch_item_id', '=', punchItem.id)
      .where('id', '=', existing.id)
      .execute();

    await ctx.trx
      .updateTable('ludy_projects.project_punch_items')
      .set({ updated_at: nextMonotonicTimestamp(ctx.now, punchItem.updated_at) })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', punchItem.id)
      .execute();

    ctx.audit({
      projectId: project.id,
      punchItemId: punchItem.id,
      photoId: existing.id,
      filename: auditValue(PHOTO_COLS, 'filename', existing.filename),
      deleted: true,
    });
    await ctx.emit('projects.punch_item.photo_deleted', {
      projectId: project.id,
      punchItemId: punchItem.id,
      photoId: existing.id,
    });

    return {
      projectId: project.id,
      punchItemId: punchItem.id,
      photoId: existing.id,
      deleted: true,
      storageKey: existing.storage_key,
    };
  },
});

// ---------------------------------------------------------------------------
// Handover Queries
// ---------------------------------------------------------------------------

export const projectHandoverList = defineQuery({
  name: 'projects.handover.list',
  input: zProjectHandoverListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectHandoverListResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);

    let q = ctx.trx
      .selectFrom('ludy_projects.project_handovers')
      .select(HANDOVER_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id);
    if (input.status) q = q.where('status', '=', input.status);

    const [rows, punchSummary] = await Promise.all([
      q
        .orderBy('handover_date', 'desc')
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(input.limit)
        .execute() as Promise<RawHandoverRow[]>,
      loadProjectPunchListSummary(ctx.trx, ctx.orgId, project.id),
    ]);

    const profiles = await memberProfilesMap(
      ctx.trx,
      rows.map((r) => r.created_by),
    );
    return {
      projectId: project.id,
      items: rows.map((r) => hydrateHandover(r, profiles)),
      punchSummary,
      canManage: canManageProject(ctx.role, userId, project.owner_user_id) && project.status !== 'archived',
    };
  },
});

export const projectHandoverGet = defineQuery({
  name: 'projects.handover.get',
  input: zProjectHandoverGetInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectHandoverDetail> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);

    const [row, punchSummary] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_projects.project_handovers')
        .select(HANDOVER_SELECT_COLS)
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', input.handoverId)
        .executeTakeFirst() as Promise<RawHandoverRow | undefined>,
      loadProjectPunchListSummary(ctx.trx, ctx.orgId, project.id),
    ]);
    if (!row) throw handoverNotFound();

    const profiles = await memberProfilesMap(ctx.trx, [row.created_by]);
    return {
      handover: hydrateHandover(row, profiles),
      punchSummary,
      canManage: canManageProject(ctx.role, userId, project.owner_user_id) && project.status !== 'archived',
    };
  },
});

// ---------------------------------------------------------------------------
// Handover Commands (manager / project owner / org owner-admin only)
// ---------------------------------------------------------------------------

export const projectHandoverCreate = defineCommand({
  name: 'projects.handover.create',
  input: zProjectHandoverCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_handovers', [
      'org_id',
      'project_id',
      'handover_number',
      'title',
      'handover_date',
      'status',
      'scope_summary',
      'client_name',
      'client_contact',
      'signed_by_client_name',
      'signed_at',
      'sign_envelope_id',
      'portal_visible',
      'open_critical_acknowledged',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectHandoverMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    await validateOptionalSignEnvelope(ctx, project, input.signEnvelopeId);

    const handoverNumber =
      input.handoverNumber ??
      (await nextAutoCode(ctx.trx, ctx.orgId, project.id, 'project_handovers', 'HO'));

    let row: RawHandoverRow;
    try {
      row = (await ctx.trx
        .insertInto('ludy_projects.project_handovers')
        .values({
          org_id: ctx.orgId,
          project_id: project.id,
          handover_number: handoverNumber,
          title: input.title,
          handover_date: input.handoverDate,
          status: 'draft',
          scope_summary: input.scopeSummary,
          client_name: input.clientName,
          client_contact: input.clientContact,
          signed_by_client_name: null,
          signed_at: null,
          sign_envelope_id: input.signEnvelopeId ?? null,
          portal_visible: input.portalVisible,
          open_critical_acknowledged: false,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(HANDOVER_SELECT_COLS)
        .executeTakeFirstOrThrow()) as RawHandoverRow;
    } catch (err) {
      if (isPgErrorCode(err, '23505')) {
        throw new DomainError(
          'PROJECT_HANDOVER_NUMBER_EXISTS',
          409,
          'Số biên bản bàn giao này đã tồn tại trong dự án',
        );
      }
      throw err;
    }

    const [profiles, punchSummary] = await Promise.all([
      memberProfilesMap(ctx.trx, [userId]),
      loadProjectPunchListSummary(ctx.trx, ctx.orgId, project.id, ctx.now),
    ]);

    ctx.audit({
      projectId: project.id,
      handoverId: row.id,
      handoverNumber: row.handover_number,
      title: auditValue(HANDOVER_COLS, 'title', row.title),
      clientName: auditValue(HANDOVER_COLS, 'client_name', row.client_name),
      portalVisible: row.portal_visible,
    });
    await ctx.emit('projects.handover.created', {
      projectId: project.id,
      handoverId: row.id,
      handoverNumber: row.handover_number,
    });

    return {
      handover: hydrateHandover(row, profiles),
      punchSummary,
    };
  },
});

export const projectHandoverUpdate = defineCommand({
  name: 'projects.handover.update',
  input: zProjectHandoverUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_handovers', [
      'handover_number',
      'title',
      'handover_date',
      'scope_summary',
      'client_name',
      'client_contact',
      'sign_envelope_id',
      'portal_visible',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectHandoverMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_handovers')
      .select(HANDOVER_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.handoverId)
      .forUpdate()
      .executeTakeFirst()) as RawHandoverRow | undefined;
    if (!existing) throw handoverNotFound();

    assertExpectedUpdatedAt(existing.updated_at, input.expectedUpdatedAt, 'PROJECT_HANDOVER_STALE');

    if (existing.status === 'signed') {
      throw new DomainError(
        'PROJECT_HANDOVER_SIGNED_IMMUTABLE',
        409,
        'Biên bản bàn giao đã ký nghiệm thu không thể chỉnh sửa hoặc xóa',
      );
    }
    if (existing.status === 'voided') {
      throw new DomainError(
        'PROJECT_HANDOVER_LOCKED',
        409,
        'Biên bản bàn giao đã hủy không thể chỉnh sửa',
      );
    }

    if (input.signEnvelopeId !== undefined) {
      await validateOptionalSignEnvelope(ctx, project, input.signEnvelopeId);
    }

    const patch: {
      handover_number?: string;
      title?: string;
      handover_date?: string;
      scope_summary?: string;
      client_name?: string;
      client_contact?: string;
      sign_envelope_id?: string | null;
      portal_visible?: boolean;
      updated_at: Date;
    } = {
      updated_at: nextMonotonicTimestamp(ctx.now, existing.updated_at),
    };

    if (input.handoverNumber !== undefined) patch.handover_number = input.handoverNumber;
    if (input.title !== undefined) patch.title = input.title;
    if (input.handoverDate !== undefined) patch.handover_date = input.handoverDate;
    if (input.scopeSummary !== undefined) patch.scope_summary = input.scopeSummary;
    if (input.clientName !== undefined) patch.client_name = input.clientName;
    if (input.clientContact !== undefined) patch.client_contact = input.clientContact;
    if (input.signEnvelopeId !== undefined) patch.sign_envelope_id = input.signEnvelopeId;
    if (input.portalVisible !== undefined) patch.portal_visible = input.portalVisible;

    if (Object.keys(patch).length <= 1) {
      throw new DomainError('VALIDATION', 422, 'Cần chọn ít nhất một trường để cập nhật biên bản bàn giao');
    }

    let updated: RawHandoverRow;
    try {
      updated = (await ctx.trx
        .updateTable('ludy_projects.project_handovers')
        .set(patch)
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', existing.id)
        .returning(HANDOVER_SELECT_COLS)
        .executeTakeFirstOrThrow()) as RawHandoverRow;
    } catch (err) {
      if (isPgErrorCode(err, '23505')) {
        throw new DomainError(
          'PROJECT_HANDOVER_NUMBER_EXISTS',
          409,
          'Số biên bản bàn giao này đã tồn tại trong dự án',
        );
      }
      throw err;
    }

    const [profiles, punchSummary] = await Promise.all([
      memberProfilesMap(ctx.trx, [updated.created_by]),
      loadProjectPunchListSummary(ctx.trx, ctx.orgId, project.id, ctx.now),
    ]);

    ctx.audit({
      projectId: project.id,
      handoverId: updated.id,
      handoverNumber: updated.handover_number,
      title: auditValue(HANDOVER_COLS, 'title', updated.title),
      portalVisible: updated.portal_visible,
    });
    await ctx.emit('projects.handover.updated', {
      projectId: project.id,
      handoverId: updated.id,
    });

    return {
      handover: hydrateHandover(updated, profiles),
      punchSummary,
    };
  },
});

export const projectHandoverMarkReady = defineCommand({
  name: 'projects.handover.mark_ready',
  input: zProjectHandoverMarkReadyInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_handovers', [
      'status',
      'open_critical_acknowledged',
      'portal_visible',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectHandoverMutateResult> => {
    const userId = userOf(ctx.actor);
    // Lock project row FOR UPDATE so concurrent punch-item creations/reopens serialize
    // against open-critical readiness validation.
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_handovers')
      .select(HANDOVER_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.handoverId)
      .forUpdate()
      .executeTakeFirst()) as RawHandoverRow | undefined;
    if (!existing) throw handoverNotFound();

    assertExpectedUpdatedAt(existing.updated_at, input.expectedUpdatedAt, 'PROJECT_HANDOVER_STALE');

    if (existing.status === 'signed') {
      throw new DomainError(
        'PROJECT_HANDOVER_SIGNED_IMMUTABLE',
        409,
        'Biên bản bàn giao đã ký nghiệm thu không thể thay đổi trạng thái',
      );
    }
    if (existing.status !== 'draft') {
      throw new DomainError(
        'PROJECT_HANDOVER_INVALID_TRANSITION',
        409,
        'Chỉ biên bản bàn giao ở trạng thái nháp mới có thể đánh dấu sẵn sàng bàn giao',
      );
    }

    const punchSummary = await loadProjectPunchListSummary(ctx.trx, ctx.orgId, project.id, ctx.now);
    if (punchSummary.openCriticalCount > 0 && !input.acknowledgeOpenCritical) {
      throw new DomainError(
        'PROJECT_HANDOVER_OPEN_CRITICAL_PUNCH_ITEMS',
        409,
        `Dự án còn ${punchSummary.openCriticalCount} hạng mục lỗi nghiêm trọng chưa hoàn tất nghiệm thu`,
      );
    }

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_handovers')
      .set({
        status: 'ready',
        open_critical_acknowledged: punchSummary.openCriticalCount > 0,
        ...(input.portalVisible !== undefined ? { portal_visible: input.portalVisible } : {}),
        updated_at: nextMonotonicTimestamp(ctx.now, existing.updated_at),
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(HANDOVER_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawHandoverRow;

    const profiles = await memberProfilesMap(ctx.trx, [updated.created_by]);

    ctx.audit({
      projectId: project.id,
      handoverId: updated.id,
      handoverNumber: updated.handover_number,
      openCriticalCount: punchSummary.openCriticalCount,
      openCriticalAcknowledged: updated.open_critical_acknowledged,
      portalVisible: updated.portal_visible,
    });
    await ctx.emit('projects.handover.marked_ready', {
      projectId: project.id,
      handoverId: updated.id,
      openCriticalAcknowledged: updated.open_critical_acknowledged,
    });

    return {
      handover: hydrateHandover(updated, profiles),
      punchSummary,
    };
  },
});

export const projectHandoverSign = defineCommand({
  name: 'projects.handover.sign',
  input: zProjectHandoverSignInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_handovers', [
      'status',
      'signed_by_client_name',
      'signed_at',
      'sign_envelope_id',
      'portal_visible',
      'open_critical_acknowledged',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectHandoverMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_handovers')
      .select(HANDOVER_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.handoverId)
      .forUpdate()
      .executeTakeFirst()) as RawHandoverRow | undefined;
    if (!existing) throw handoverNotFound();

    assertExpectedUpdatedAt(existing.updated_at, input.expectedUpdatedAt, 'PROJECT_HANDOVER_STALE');

    if (existing.status === 'signed') {
      throw new DomainError(
        'PROJECT_HANDOVER_SIGNED_IMMUTABLE',
        409,
        'Biên bản bàn giao đã ký nghiệm thu không thể ký lại hoặc chỉnh sửa',
      );
    }
    if (existing.status !== 'ready') {
      throw new DomainError(
        'PROJECT_HANDOVER_INVALID_TRANSITION',
        409,
        'Chỉ biên bản bàn giao đã đánh dấu sẵn sàng mới có thể xác nhận ký nghiệm thu',
      );
    }

    const punchSummary = await loadProjectPunchListSummary(ctx.trx, ctx.orgId, project.id, ctx.now);
    if (punchSummary.openCriticalCount > 0 && !input.acknowledgeOpenCritical) {
      throw new DomainError(
        'PROJECT_HANDOVER_OPEN_CRITICAL_PUNCH_ITEMS',
        409,
        `Dự án vẫn còn ${punchSummary.openCriticalCount} lỗi nghiêm trọng chưa được nghiệm thu hoặc xác nhận bỏ qua trước khi ký bàn giao`,
      );
    }

    const effectiveSignEnvelopeId =
      input.signEnvelopeId !== undefined ? input.signEnvelopeId : existing.sign_envelope_id;
    await validateOptionalSignEnvelope(ctx, project, effectiveSignEnvelopeId, true);

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_handovers')
      .set({
        status: 'signed',
        signed_by_client_name: input.signedByClientName,
        signed_at: ctx.now,
        open_critical_acknowledged: punchSummary.openCriticalCount > 0,
        ...(input.signEnvelopeId !== undefined ? { sign_envelope_id: input.signEnvelopeId } : {}),
        ...(input.portalVisible !== undefined ? { portal_visible: input.portalVisible } : {}),
        updated_at: nextMonotonicTimestamp(ctx.now, existing.updated_at),
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(HANDOVER_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawHandoverRow;

    const profiles = await memberProfilesMap(ctx.trx, [updated.created_by]);

    ctx.audit({
      projectId: project.id,
      handoverId: updated.id,
      handoverNumber: updated.handover_number,
      signedByClientName: auditValue(HANDOVER_COLS, 'signed_by_client_name', updated.signed_by_client_name),
      signEnvelopeId: updated.sign_envelope_id,
      portalVisible: updated.portal_visible,
      openCriticalCount: punchSummary.openCriticalCount,
      openCriticalAcknowledged: updated.open_critical_acknowledged,
    });
    await ctx.emit('projects.handover.signed', {
      projectId: project.id,
      handoverId: updated.id,
      handoverNumber: updated.handover_number,
    });

    return {
      handover: hydrateHandover(updated, profiles),
      punchSummary,
    };
  },
});

export const projectHandoverVoid = defineCommand({
  name: 'projects.handover.void',
  input: zProjectHandoverVoidInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_handovers', [
      'status',
      'portal_visible',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectHandoverMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_handovers')
      .select(HANDOVER_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.handoverId)
      .forUpdate()
      .executeTakeFirst()) as RawHandoverRow | undefined;
    if (!existing) throw handoverNotFound();

    assertExpectedUpdatedAt(existing.updated_at, input.expectedUpdatedAt, 'PROJECT_HANDOVER_STALE');

    if (existing.status === 'signed') {
      throw new DomainError(
        'PROJECT_HANDOVER_SIGNED_IMMUTABLE',
        409,
        'Biên bản bàn giao đã ký nghiệm thu là chứng từ cố định và không thể hủy',
      );
    }
    if (existing.status === 'voided') {
      throw new DomainError(
        'PROJECT_HANDOVER_LOCKED',
        409,
        'Biên bản bàn giao này đã được hủy trước đó',
      );
    }

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_handovers')
      .set({
        status: 'voided',
        portal_visible: false,
        updated_at: nextMonotonicTimestamp(ctx.now, existing.updated_at),
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(HANDOVER_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawHandoverRow;

    const [profiles, punchSummary] = await Promise.all([
      memberProfilesMap(ctx.trx, [updated.created_by]),
      loadProjectPunchListSummary(ctx.trx, ctx.orgId, project.id, ctx.now),
    ]);

    ctx.audit({
      projectId: project.id,
      handoverId: updated.id,
      handoverNumber: updated.handover_number,
      previousStatus: existing.status,
      status: updated.status,
    });
    await ctx.emit('projects.handover.voided', {
      projectId: project.id,
      handoverId: updated.id,
    });

    return {
      handover: hydrateHandover(updated, profiles),
      punchSummary,
    };
  },
});

export const projectHandoverDelete = defineCommand({
  name: 'projects.handover.delete',
  input: zProjectHandoverDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_handovers', ['org_id', 'project_id', 'id']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectHandoverDeleteResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_handovers')
      .select(['id', 'handover_number', 'title', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.handoverId)
      .forUpdate()
      .executeTakeFirst()) as
      | { id: string; handover_number: string; title: string; status: ProjectHandoverStatusContract }
      | undefined;
    if (!existing) throw handoverNotFound();

    if (existing.status === 'signed') {
      throw new DomainError(
        'PROJECT_HANDOVER_SIGNED_IMMUTABLE',
        409,
        'Biên bản bàn giao đã ký nghiệm thu không thể xóa',
      );
    }
    if (existing.status !== 'draft') {
      throw new DomainError(
        'PROJECT_HANDOVER_LOCKED',
        409,
        'Chỉ có thể xóa biên bản bàn giao ở trạng thái nháp',
      );
    }

    await ctx.trx
      .deleteFrom('ludy_projects.project_handovers')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      projectId: project.id,
      handoverId: existing.id,
      handoverNumber: existing.handover_number,
      title: auditValue(HANDOVER_COLS, 'title', existing.title),
      deleted: true,
    });
    await ctx.emit('projects.handover.deleted', {
      projectId: project.id,
      handoverId: existing.id,
    });

    return {
      projectId: project.id,
      handoverId: existing.id,
      deleted: true,
    };
  },
});

export const projectPunchHandoverCommands = [
  projectPunchItemCreate,
  projectPunchItemUpdate,
  projectPunchItemTransition,
  projectPunchItemDelete,
  projectPunchItemPhotoAttach,
  projectPunchItemPhotoDelete,
  projectHandoverCreate,
  projectHandoverUpdate,
  projectHandoverMarkReady,
  projectHandoverSign,
  projectHandoverVoid,
  projectHandoverDelete,
] as const;

export const projectPunchHandoverQueries = [
  projectPunchItemList,
  projectPunchItemGet,
  projectPunchItemPhotoDownloadMeta,
  projectPunchListSummary,
  projectHandoverList,
  projectHandoverGet,
] as const;
