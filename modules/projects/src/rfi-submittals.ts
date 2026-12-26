// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 45B Slice 1 (#13145): Project RFI & Submittal Register,
// Ball-in-Court Tracking, and Append-Only Activity Log commands and queries.
// Every state write runs through Runtime.execute() with canonical lock ordering
// (project -> project_rfi_submittal -> project_rfi_submittal_entry), human-only
// RBAC (owner / admin / member; viewer and agents excluded), atomic seq_no
// allocation, closed/voided immutability, and append-only entry trails.
import { sql } from 'kysely';
import {
  PROJECT_RFI_SUBMITTAL_DECIDED_BY_NAME_MAX,
  PROJECT_RFI_SUBMITTAL_ENTRIES_MAX,
  auditValue,
  tableWrite,
  zProjectRfiSubmittalCloseInput,
  zProjectRfiSubmittalCreateInput,
  zProjectRfiSubmittalEntryAddInput,
  zProjectRfiSubmittalGetInput,
  zProjectRfiSubmittalHandoffInput,
  zProjectRfiSubmittalListInput,
  zProjectRfiSubmittalUpdateInput,
  zProjectRfiSubmittalVoidInput,
  type ProjectRfiSubmittalBallInCourtContract,
  type ProjectRfiSubmittalCostCurrencyContract,
  type ProjectRfiSubmittalDecisionContract,
  type ProjectRfiSubmittalDetail,
  type ProjectRfiSubmittalDisciplineContract,
  type ProjectRfiSubmittalEntryItem,
  type ProjectRfiSubmittalEntryKindContract,
  type ProjectRfiSubmittalEntryMutateResult,
  type ProjectRfiSubmittalKindContract,
  type ProjectRfiSubmittalListResult,
  type ProjectRfiSubmittalMutateResult,
  type ProjectRfiSubmittalPriorityContract,
  type ProjectRfiSubmittalStatusContract,
  type ProjectRfiSubmittalSummary,
  type ProjectRfiSubmittalView,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { toIso } from './expenses.ts';
import { projectsManifest } from './manifest.ts';
import {
  READERS,
  WRITERS,
  assertNotArchived,
  loadProject,
  memberProfilesMap,
  ownerDisplayName,
  safePublicMemberName,
  userOf,
  type MemberProfile,
  type ProjectRow,
  type Trx,
} from './shared.ts';

const TABLES = projectsManifest.tables;
const RFI_COLS = TABLES.ludy_projects.project_rfi_submittal;
const ENTRY_COLS = TABLES.ludy_projects.project_rfi_submittal_entry;

const RESOLVED_STATUSES = new Set<ProjectRfiSubmittalStatusContract>([
  'closed',
  'void',
  'approved',
  'approved_with_comments',
]);

const TERMINAL_STATUSES = new Set<ProjectRfiSubmittalStatusContract>(['closed', 'void']);
const DECISION_STATUSES = new Set<ProjectRfiSubmittalStatusContract>([
  'approved',
  'approved_with_comments',
  'revise_resubmit',
  'rejected',
]);

async function assertEntryCapNotReached(
  trx: Trx,
  orgId: string,
  projectId: string,
  rfiSubmittalId: string,
): Promise<void> {
  const { rows } = await sql<{ cnt: number }>`
    SELECT pg_catalog.count(*)::integer AS cnt
      FROM ludy_projects.project_rfi_submittal_entry e
     WHERE e.org_id = ${orgId}::uuid
       AND e.project_id = ${projectId}::uuid
       AND e.rfi_submittal_id = ${rfiSubmittalId}::uuid`.execute(trx);
  if (Number(rows[0]?.cnt ?? 0) >= PROJECT_RFI_SUBMITTAL_ENTRIES_MAX) {
    throw new DomainError(
      'PROJECT_RFI_SUBMITTAL_ENTRIES_MAX',
      422,
      'Mục RFI/hồ sơ trình duyệt này đã đạt giới hạn tối đa 200 lượt trao đổi và ghi nhận',
    );
  }
}

const projectTarget = (input: { projectId: string }) => ({
  type: 'projects.project',
  id: input.projectId,
});

const rfiNotFound = () =>
  new DomainError('PROJECT_RFI_SUBMITTAL_NOT_FOUND', 404, 'Không tìm thấy RFI hoặc hồ sơ trình duyệt này trong dự án');

const rfiStale = () =>
  new DomainError(
    'PROJECT_RFI_SUBMITTAL_STALE',
    409,
    'Mục RFI/trình duyệt vừa được cập nhật đồng thời, vui lòng tải lại trước khi lưu',
  );

const rfiImmutable = () =>
  new DomainError(
    'PROJECT_RFI_SUBMITTAL_IMMUTABLE',
    409,
    'Mục RFI/trình duyệt đã đóng hoặc đã hủy nên không thể chỉnh sửa hoặc thêm ghi nhận',
  );

function isPgErrorCode(err: unknown, code: string): boolean {
  if (!err || typeof err !== 'object') return false;
  if ((err as { code?: unknown }).code === code) return true;
  const cause = (err as { cause?: unknown }).cause;
  return Boolean(cause && typeof cause === 'object' && (cause as { code?: unknown }).code === code);
}

function nextMonotonicTimestamp(now: Date, previous: Date | string): Date {
  const prevMs = new Date(toIso(previous)).getTime();
  return new Date(Math.max(now.getTime(), prevMs + 1));
}

function assertExpectedUpdatedAt(
  actual: Date | string,
  expected: string | undefined,
): void {
  if (expected === undefined) return;
  if (toIso(actual) !== expected) {
    throw rfiStale();
  }
}

function escapeIlike(term: string): string {
  return term.replace(/[\\%_]/g, (c) => `\\${c}`);
}

const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

function utcDateIso(now: Date): string {
  // Vietnam calendar day (Asia/Ho_Chi_Minh, permanent UTC+07:00 without DST)
  return new Date(now.getTime() + VN_OFFSET_MS).toISOString().slice(0, 10);
}

function normalizeCostImpactAmount(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  let parsed: InstanceType<typeof Decimal>;
  try {
    parsed = money(value);
  } catch {
    throw new DomainError(
      'PROJECT_RFI_SUBMITTAL_INVALID_COST_IMPACT',
      422,
      'Giá trị ảnh hưởng chi phí không hợp lệ',
    );
  }
  if (!parsed.isFinite() || parsed.isNegative()) {
    throw new DomainError(
      'PROJECT_RFI_SUBMITTAL_INVALID_COST_IMPACT',
      422,
      'Giá trị ảnh hưởng chi phí không được âm',
    );
  }
  return parsed.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

function formatCostImpactAmount(value: string | null): string | null {
  if (value === null) return null;
  return money(value).toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

async function loadRfiProject(
  trx: Trx,
  orgId: string,
  projectId: string,
  lock: boolean | 'share',
): Promise<ProjectRow> {
  try {
    return await loadProject(trx, orgId, projectId, lock);
  } catch (err) {
    if (err instanceof DomainError && err.code === 'PROJECT_NOT_FOUND') {
      const tmpl = await trx
        .selectFrom('ludy_projects.project')
        .select('id')
        .where('org_id', '=', orgId)
        .where('id', '=', projectId)
        .where('is_template', '=', true)
        .executeTakeFirst();
      if (tmpl) {
        throw new DomainError(
          'PROJECT_TEMPLATE_FORBIDDEN',
          409,
          'Không thể quản lý RFI hoặc hồ sơ trình duyệt trên mẫu dự án',
        );
      }
    }
    throw err;
  }
}

async function assertLinkedReferences(
  trx: Trx,
  orgId: string,
  projectId: string,
  refs: {
    assigneeUserId?: string | null | undefined;
    drawingId?: string | null | undefined;
    milestoneId?: string | null | undefined;
    taskId?: string | null | undefined;
  },
): Promise<void> {
  if (refs.assigneeUserId) {
    const member = await trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('user_id')
      .where('org_id', '=', orgId)
      .where('user_id', '=', refs.assigneeUserId)
      .executeTakeFirst();
    if (!member) {
      throw new DomainError(
        'PROJECT_RFI_SUBMITTAL_INVALID_ASSIGNEE',
        422,
        'Người phụ trách không thuộc tổ chức này',
      );
    }
  }
  if (refs.drawingId) {
    const drawing = await trx
      .selectFrom('ludy_projects.project_drawings')
      .select('id')
      .where('org_id', '=', orgId)
      .where('project_id', '=', projectId)
      .where('id', '=', refs.drawingId)
      .executeTakeFirst();
    if (!drawing) {
      throw new DomainError('PROJECT_DRAWING_NOT_FOUND', 404, 'Không tìm thấy bản vẽ liên kết trong dự án');
    }
  }
  if (refs.milestoneId) {
    const milestone = await trx
      .selectFrom('ludy_projects.project_milestone')
      .select('id')
      .where('org_id', '=', orgId)
      .where('project_id', '=', projectId)
      .where('id', '=', refs.milestoneId)
      .executeTakeFirst();
    if (!milestone) {
      throw new DomainError('PROJECT_MILESTONE_NOT_FOUND', 404, 'Không tìm thấy cột mốc liên kết trong dự án');
    }
  }
  if (refs.taskId) {
    const taskLink = await trx
      .selectFrom('ludy_projects.project_task')
      .select('task_id')
      .where('org_id', '=', orgId)
      .where('project_id', '=', projectId)
      .where('task_id', '=', refs.taskId)
      .executeTakeFirst();
    if (!taskLink) {
      throw new DomainError('PROJECT_TASK_NOT_FOUND', 404, 'Không tìm thấy công việc liên kết trong dự án');
    }
  }
}

function mapLinkedRefConstraintError(error: unknown): never {
  if (isPgErrorCode(error, '23505')) {
    throw new DomainError(
      'PROJECT_RFI_SUBMITTAL_CODE_TAKEN',
      409,
      'Mã RFI/trình duyệt này đã tồn tại trong dự án',
    );
  }
  if (isPgErrorCode(error, '23503')) {
    const constraint =
      typeof error === 'object' && error !== null && 'constraint' in error
        ? String((error as { constraint?: unknown }).constraint ?? '')
        : '';
    if (constraint === 'project_rfi_submittal_drawing_fk') {
      throw new DomainError('PROJECT_DRAWING_NOT_FOUND', 404, 'Không tìm thấy bản vẽ liên kết trong dự án');
    }
    if (constraint === 'project_rfi_submittal_milestone_fk') {
      throw new DomainError('PROJECT_MILESTONE_NOT_FOUND', 404, 'Không tìm thấy cột mốc liên kết trong dự án');
    }
    if (constraint === 'project_rfi_submittal_task_fk') {
      throw new DomainError('PROJECT_TASK_NOT_FOUND', 404, 'Không tìm thấy công việc liên kết trong dự án');
    }
  }
  throw error;
}

// ---------------------------------------------------------------------------
// Raw rows & hydrators
// ---------------------------------------------------------------------------

interface RawRfiRow {
  id: string;
  project_id: string;
  seq_no: number;
  code: string;
  kind: ProjectRfiSubmittalKindContract;
  title: string;
  description: string;
  discipline: ProjectRfiSubmittalDisciplineContract;
  ball_in_court: ProjectRfiSubmittalBallInCourtContract;
  status: ProjectRfiSubmittalStatusContract;
  priority: ProjectRfiSubmittalPriorityContract;
  due_on: string | null;
  cost_impact: boolean;
  cost_impact_amount: string | null;
  cost_impact_currency: ProjectRfiSubmittalCostCurrencyContract | null;
  schedule_impact_days: number | null;
  spec_section: string;
  location: string;
  assignee_user_id: string | null;
  drawing_id: string | null;
  milestone_id: string | null;
  task_id: string | null;
  portal_visible: boolean;
  portal_decision_allowed: boolean;
  decided_by_name: string | null;
  decided_by_user_id: string | null;
  decided_at: Date | string | null;
  closed_by: string | null;
  closed_at: Date | string | null;
  voided_by: string | null;
  voided_at: Date | string | null;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RawEntryRow {
  id: string;
  project_id: string;
  rfi_submittal_id: string;
  entry_kind: ProjectRfiSubmittalEntryKindContract;
  body: string;
  from_ball_in_court: ProjectRfiSubmittalBallInCourtContract | null;
  to_ball_in_court: ProjectRfiSubmittalBallInCourtContract | null;
  decision: ProjectRfiSubmittalDecisionContract | null;
  portal_visible: boolean;
  tainted: boolean;
  actor_user_id: string | null;
  external_actor_name: string | null;
  created_at: Date | string;
}

const RFI_SELECT_COLS = [
  'id',
  'project_id',
  'seq_no',
  'code',
  'kind',
  'title',
  'description',
  'discipline',
  'ball_in_court',
  'status',
  'priority',
  'due_on',
  'cost_impact',
  'cost_impact_amount',
  'cost_impact_currency',
  'schedule_impact_days',
  'spec_section',
  'location',
  'assignee_user_id',
  'drawing_id',
  'milestone_id',
  'task_id',
  'portal_visible',
  'portal_decision_allowed',
  'decided_by_name',
  'decided_by_user_id',
  'decided_at',
  'closed_by',
  'closed_at',
  'voided_by',
  'voided_at',
  'created_by',
  'created_at',
  'updated_at',
] as const;

const ENTRY_SELECT_COLS = [
  'id',
  'project_id',
  'rfi_submittal_id',
  'entry_kind',
  'body',
  'from_ball_in_court',
  'to_ball_in_court',
  'decision',
  'portal_visible',
  'tainted',
  'actor_user_id',
  'external_actor_name',
  'created_at',
] as const;

function hydrateEntry(
  row: RawEntryRow,
  profiles: Map<string, MemberProfile>,
): ProjectRfiSubmittalEntryItem {
  return {
    id: row.id,
    projectId: row.project_id,
    rfiSubmittalId: row.rfi_submittal_id,
    entryKind: row.entry_kind,
    body: row.body,
    fromBallInCourt: row.from_ball_in_court,
    toBallInCourt: row.to_ball_in_court,
    decision: row.decision,
    portalVisible: row.portal_visible,
    tainted: row.tainted,
    actorUserId: row.actor_user_id,
    actorName: ownerDisplayName(profiles, row.actor_user_id),
    externalActorName: row.external_actor_name,
    createdAt: toIso(row.created_at),
  };
}

async function hydrateRfiBatch(
  trx: Trx,
  orgId: string,
  projectId: string,
  rows: RawRfiRow[],
  todayIso: string,
): Promise<ProjectRfiSubmittalView[]> {
  if (rows.length === 0) return [];
  const itemIds = rows.map((r) => r.id);
  const drawingIds = [...new Set(rows.map((r) => r.drawing_id).filter((v): v is string => v !== null))];
  const milestoneIds = [...new Set(rows.map((r) => r.milestone_id).filter((v): v is string => v !== null))];
  const taskIds = [...new Set(rows.map((r) => r.task_id).filter((v): v is string => v !== null))];

  const userIds = new Set<string>();
  for (const r of rows) {
    userIds.add(r.created_by);
    if (r.assignee_user_id) userIds.add(r.assignee_user_id);
    if (r.decided_by_user_id) userIds.add(r.decided_by_user_id);
    if (r.closed_by) userIds.add(r.closed_by);
    if (r.voided_by) userIds.add(r.voided_by);
  }

  const [countRows, drawingRows, milestoneRows, taskRows, profiles] = await Promise.all([
    trx
      .selectFrom('ludy_projects.project_rfi_submittal_entry')
      .select(['rfi_submittal_id', sql<number>`pg_catalog.count(*)::integer`.as('cnt')])
      .where('org_id', '=', orgId)
      .where('project_id', '=', projectId)
      .where('rfi_submittal_id', 'in', itemIds)
      .groupBy('rfi_submittal_id')
      .execute(),
    drawingIds.length > 0
      ? trx
          .selectFrom('ludy_projects.project_drawings')
          .select(['id', 'drawing_number', 'title'])
          .where('org_id', '=', orgId)
          .where('project_id', '=', projectId)
          .where('id', 'in', drawingIds)
          .execute()
      : Promise.resolve([]),
    milestoneIds.length > 0
      ? trx
          .selectFrom('ludy_projects.project_milestone')
          .select(['id', 'name'])
          .where('org_id', '=', orgId)
          .where('project_id', '=', projectId)
          .where('id', 'in', milestoneIds)
          .execute()
      : Promise.resolve([]),
    taskIds.length > 0
      ? trx
          .selectFrom('ludy_kernel.task as t')
          .innerJoin('ludy_projects.project_task as pt', (join) =>
            join
              .onRef('pt.org_id', '=', 't.org_id')
              .onRef('pt.task_id', '=', 't.id')
              .on('pt.project_id', '=', projectId),
          )
          .select(['t.id', 't.title'])
          .where('t.org_id', '=', orgId)
          .where('t.id', 'in', taskIds)
          .execute()
      : Promise.resolve([]),
    memberProfilesMap(trx, [...userIds]),
  ]);

  const countsByItem = new Map<string, number>();
  for (const c of countRows) countsByItem.set(c.rfi_submittal_id, Number(c.cnt));
  const drawingsById = new Map<string, { drawing_number: string; title: string }>();
  for (const d of drawingRows) drawingsById.set(d.id, d);
  const milestonesById = new Map<string, string>();
  for (const m of milestoneRows) milestonesById.set(m.id, m.name);
  const tasksById = new Map<string, string>();
  for (const t of taskRows) tasksById.set(t.id, t.title);

  return rows.map((row) => {
    const drawing = row.drawing_id ? drawingsById.get(row.drawing_id) ?? null : null;
    const isOverdue =
      row.due_on !== null &&
      row.due_on < todayIso &&
      !RESOLVED_STATUSES.has(row.status);
    return {
      id: row.id,
      projectId: row.project_id,
      seqNo: row.seq_no,
      code: row.code,
      kind: row.kind,
      title: row.title,
      description: row.description,
      discipline: row.discipline,
      ballInCourt: row.ball_in_court,
      status: row.status,
      priority: row.priority,
      dueOn: row.due_on,
      isOverdue,
      costImpact: row.cost_impact,
      costImpactAmount: formatCostImpactAmount(row.cost_impact_amount),
      costImpactCurrency: row.cost_impact_currency,
      scheduleImpactDays: row.schedule_impact_days,
      specSection: row.spec_section,
      location: row.location,
      assigneeUserId: row.assignee_user_id,
      assigneeName: ownerDisplayName(profiles, row.assignee_user_id),
      drawingId: row.drawing_id,
      drawingNumber: drawing ? drawing.drawing_number : null,
      drawingTitle: drawing ? drawing.title : null,
      milestoneId: row.milestone_id,
      milestoneName: row.milestone_id ? milestonesById.get(row.milestone_id) ?? null : null,
      taskId: row.task_id && tasksById.has(row.task_id) ? row.task_id : null,
      taskTitle: row.task_id ? tasksById.get(row.task_id) ?? null : null,
      portalVisible: row.portal_visible,
      portalDecisionAllowed: row.portal_decision_allowed,
      decidedByName: row.decided_by_name,
      decidedByUserId: row.decided_by_user_id,
      decidedByUserName: ownerDisplayName(profiles, row.decided_by_user_id),
      decidedAt: row.decided_at ? toIso(row.decided_at) : null,
      closedBy: row.closed_by,
      closedByName: ownerDisplayName(profiles, row.closed_by),
      closedAt: row.closed_at ? toIso(row.closed_at) : null,
      voidedBy: row.voided_by,
      voidedByName: ownerDisplayName(profiles, row.voided_by),
      voidedAt: row.voided_at ? toIso(row.voided_at) : null,
      entryCount: countsByItem.get(row.id) ?? 0,
      createdBy: row.created_by,
      createdByName: ownerDisplayName(profiles, row.created_by),
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  });
}

export async function loadProjectRfiSubmittalSummary(
  trx: Trx,
  orgId: string,
  projectId: string,
  todayIso: string,
): Promise<ProjectRfiSubmittalSummary> {
  const { rows } = await sql<{
    total_items: number;
    open_rfis: number;
    open_submittals: number;
    awaiting_client: number;
    awaiting_external: number;
    awaiting_internal: number;
    overdue_count: number;
    portal_visible_count: number;
    closed_count: number;
    void_count: number;
  }>`
    SELECT
      pg_catalog.count(*)::integer AS total_items,
      pg_catalog.count(*) FILTER (WHERE r.kind = 'rfi' AND r.status NOT IN ('closed', 'void'))::integer AS open_rfis,
      pg_catalog.count(*) FILTER (WHERE r.kind = 'submittal' AND r.status NOT IN ('closed', 'void'))::integer AS open_submittals,
      pg_catalog.count(*) FILTER (WHERE r.ball_in_court = 'client' AND r.status NOT IN ('closed', 'void'))::integer AS awaiting_client,
      pg_catalog.count(*) FILTER (WHERE r.ball_in_court IN ('design', 'consultant', 'subcontractor') AND r.status NOT IN ('closed', 'void'))::integer AS awaiting_external,
      pg_catalog.count(*) FILTER (WHERE r.ball_in_court = 'internal' AND r.status NOT IN ('closed', 'void'))::integer AS awaiting_internal,
      pg_catalog.count(*) FILTER (
        WHERE r.due_on IS NOT NULL
          AND r.due_on < ${todayIso}::date
          AND r.status NOT IN ('closed', 'void', 'approved', 'approved_with_comments')
      )::integer AS overdue_count,
      pg_catalog.count(*) FILTER (WHERE r.portal_visible = true AND r.status NOT IN ('draft', 'void'))::integer AS portal_visible_count,
      pg_catalog.count(*) FILTER (WHERE r.status = 'closed')::integer AS closed_count,
      pg_catalog.count(*) FILTER (WHERE r.status = 'void')::integer AS void_count
    FROM ludy_projects.project_rfi_submittal r
    WHERE r.org_id = ${orgId}::uuid
      AND r.project_id = ${projectId}::uuid`.execute(trx);

  const a = rows[0];
  return {
    totalItems: Number(a?.total_items ?? 0),
    openRfis: Number(a?.open_rfis ?? 0),
    openSubmittals: Number(a?.open_submittals ?? 0),
    awaitingClient: Number(a?.awaiting_client ?? 0),
    awaitingExternal: Number(a?.awaiting_external ?? 0),
    awaitingInternal: Number(a?.awaiting_internal ?? 0),
    overdueCount: Number(a?.overdue_count ?? 0),
    portalVisibleCount: Number(a?.portal_visible_count ?? 0),
    closedCount: Number(a?.closed_count ?? 0),
    voidCount: Number(a?.void_count ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export const projectRfiSubmittalList = defineQuery({
  name: 'projects.rfi_submittal.list',
  input: zProjectRfiSubmittalListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectRfiSubmittalListResult> => {
    const project = await loadRfiProject(ctx.trx, ctx.orgId, input.projectId, false);
    const todayIso = utcDateIso(ctx.now);

    let q = ctx.trx
      .selectFrom('ludy_projects.project_rfi_submittal')
      .select(RFI_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id);

    if (input.kind !== undefined) {
      q = q.where('kind', '=', input.kind);
    }
    if (input.status !== undefined) {
      q = q.where('status', '=', input.status);
    }
    if (input.ballInCourt !== undefined) {
      q = q.where('ball_in_court', '=', input.ballInCourt);
    }
    if (input.discipline !== undefined) {
      q = q.where('discipline', '=', input.discipline);
    }
    if (input.portalVisible !== undefined) {
      q = q.where('portal_visible', '=', input.portalVisible);
    }
    if (input.linkedDrawingId !== undefined) {
      q = q.where('drawing_id', '=', input.linkedDrawingId);
    }
    if (input.overdueOnly === true) {
      q = q
        .where('due_on', 'is not', null)
        .where('due_on', '<', todayIso)
        .where('status', 'not in', ['closed', 'void', 'approved', 'approved_with_comments']);
    }
    if (input.search && input.search.length > 0) {
      const pattern = `%${escapeIlike(input.search)}%`;
      q = q.where((eb) =>
        eb.or([
          eb('code', 'ilike', pattern),
          eb('title', 'ilike', pattern),
          eb('description', 'ilike', pattern),
          eb('spec_section', 'ilike', pattern),
          eb('location', 'ilike', pattern),
        ]),
      );
    }

    const rows = (await q
      .orderBy('seq_no', 'desc')
      .orderBy('id', 'desc')
      .limit(input.limit)
      .execute()) as RawRfiRow[];

    const [items, summary] = await Promise.all([
      hydrateRfiBatch(ctx.trx, ctx.orgId, project.id, rows, todayIso),
      loadProjectRfiSubmittalSummary(ctx.trx, ctx.orgId, project.id, todayIso),
    ]);

    return {
      items,
      summary,
      canWrite: ctx.role !== 'viewer' && project.status !== 'archived',
    };
  },
});

export const projectRfiSubmittalGet = defineQuery({
  name: 'projects.rfi_submittal.get',
  input: zProjectRfiSubmittalGetInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectRfiSubmittalDetail> => {
    const project = await loadRfiProject(ctx.trx, ctx.orgId, input.projectId, false);
    const todayIso = utcDateIso(ctx.now);

    const row = (await ctx.trx
      .selectFrom('ludy_projects.project_rfi_submittal')
      .select(RFI_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.rfiSubmittalId)
      .executeTakeFirst()) as RawRfiRow | undefined;
    if (!row) throw rfiNotFound();

    const entryRows = (await ctx.trx
      .selectFrom('ludy_projects.project_rfi_submittal_entry')
      .select(ENTRY_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('rfi_submittal_id', '=', row.id)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(PROJECT_RFI_SUBMITTAL_ENTRIES_MAX + 5)
      .execute()) as RawEntryRow[];

    const entryUserIds = new Set<string>();
    for (const e of entryRows) {
      if (e.actor_user_id) entryUserIds.add(e.actor_user_id);
    }

    const [[item], entryProfiles] = await Promise.all([
      hydrateRfiBatch(ctx.trx, ctx.orgId, project.id, [row], todayIso),
      memberProfilesMap(ctx.trx, [...entryUserIds]),
    ]);

    return {
      item: item!,
      entries: entryRows.map((e) => hydrateEntry(e, entryProfiles)),
      canWrite: ctx.role !== 'viewer' && project.status !== 'archived',
    };
  },
});

// ---------------------------------------------------------------------------
// Commands (human-only WRITERS: owner / admin / member; no viewer / agents)
// ---------------------------------------------------------------------------

export const projectRfiSubmittalCreate = defineCommand({
  name: 'projects.rfi_submittal.create',
  input: zProjectRfiSubmittalCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_rfi_submittal', [
      'org_id',
      'project_id',
      'seq_no',
      'code',
      'kind',
      'title',
      'description',
      'discipline',
      'ball_in_court',
      'status',
      'priority',
      'due_on',
      'cost_impact',
      'cost_impact_amount',
      'cost_impact_currency',
      'schedule_impact_days',
      'spec_section',
      'location',
      'assignee_user_id',
      'drawing_id',
      'milestone_id',
      'task_id',
      'portal_visible',
      'portal_decision_allowed',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_rfi_submittal_entry', [
      'org_id',
      'project_id',
      'rfi_submittal_id',
      'entry_kind',
      'body',
      'portal_visible',
      'tainted',
      'actor_user_id',
      'created_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectRfiSubmittalMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadRfiProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);

    const normalizedAmount = normalizeCostImpactAmount(input.costImpactAmount);
    const costImpactCurrency =
      normalizedAmount != null ? (input.costImpactCurrency ?? null) : null;
    if (normalizedAmount != null && costImpactCurrency == null) {
      throw new DomainError(
        'PROJECT_RFI_SUBMITTAL_INVALID_COST_IMPACT',
        422,
        'Vui lòng chọn loại tiền tệ khi nhập giá trị ảnh hưởng chi phí',
      );
    }
    const effectiveCostImpact = input.costImpact || normalizedAmount != null;

    await assertLinkedReferences(ctx.trx, ctx.orgId, project.id, {
      assigneeUserId: input.assigneeUserId,
      drawingId: input.drawingId,
      milestoneId: input.milestoneId,
      taskId: input.taskId,
    });

    const seqRes = await sql<{ next_seq: number }>`
      SELECT (COALESCE(pg_catalog.max(r.seq_no), 0) + 1)::integer AS next_seq
        FROM ludy_projects.project_rfi_submittal r
       WHERE r.org_id = ${ctx.orgId}::uuid
         AND r.project_id = ${project.id}::uuid`.execute(ctx.trx);
    const seqNo = Number(seqRes.rows[0]?.next_seq ?? 1);

    let code = input.code;
    if (!code) {
      const prefix = input.kind === 'rfi' ? 'RFI' : 'SUB';
      let candidateNum = seqNo;
      let candidate = `${prefix}-${String(candidateNum).padStart(3, '0')}`;
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const collision = await sql<{ found: number }>`
          SELECT 1 AS found
            FROM ludy_projects.project_rfi_submittal r
           WHERE r.org_id = ${ctx.orgId}::uuid
             AND r.project_id = ${project.id}::uuid
             AND pg_catalog.upper(pg_catalog.btrim(r.code)) = ${candidate.toUpperCase()}
           LIMIT 1`.execute(ctx.trx);
        if (collision.rows.length === 0) break;
        candidateNum += 1;
        candidate = `${prefix}-${String(candidateNum).padStart(3, '0')}`;
      }
      code = candidate;
    }

    let row: RawRfiRow;
    try {
      row = (await ctx.trx
        .insertInto('ludy_projects.project_rfi_submittal')
        .values({
          org_id: ctx.orgId,
          project_id: project.id,
          seq_no: seqNo,
          code,
          kind: input.kind,
          title: input.title,
          description: input.description,
          discipline: input.discipline,
          ball_in_court: input.ballInCourt,
          status: input.status,
          priority: input.priority,
          due_on: input.dueOn ?? null,
          cost_impact: effectiveCostImpact,
          cost_impact_amount: normalizedAmount ?? null,
          cost_impact_currency: costImpactCurrency,
          schedule_impact_days: input.scheduleImpactDays ?? null,
          spec_section: input.specSection,
          location: input.location,
          assignee_user_id: input.assigneeUserId ?? null,
          drawing_id: input.drawingId ?? null,
          milestone_id: input.milestoneId ?? null,
          task_id: input.taskId ?? null,
          portal_visible: input.portalVisible,
          portal_decision_allowed: input.portalDecisionAllowed,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(RFI_SELECT_COLS)
        .executeTakeFirstOrThrow()) as RawRfiRow;
    } catch (error) {
      mapLinkedRefConstraintError(error);
    }

    if (input.initialQuestionBody) {
      await ctx.trx
        .insertInto('ludy_projects.project_rfi_submittal_entry')
        .values({
          org_id: ctx.orgId,
          project_id: project.id,
          rfi_submittal_id: row.id,
          entry_kind: 'question',
          body: input.initialQuestionBody,
          portal_visible: input.portalVisible,
          tainted: false,
          actor_user_id: userId,
          created_at: ctx.now,
        })
        .execute();
    }

    const todayIso = utcDateIso(ctx.now);
    const [[item], summary] = await Promise.all([
      hydrateRfiBatch(ctx.trx, ctx.orgId, project.id, [row], todayIso),
      loadProjectRfiSubmittalSummary(ctx.trx, ctx.orgId, project.id, todayIso),
    ]);

    ctx.audit({
      projectId: project.id,
      rfiSubmittalId: row.id,
      seqNo: row.seq_no,
      code: row.code,
      kind: row.kind,
      discipline: row.discipline,
      ballInCourt: row.ball_in_court,
      status: row.status,
      portalVisible: row.portal_visible,
      portalDecisionAllowed: row.portal_decision_allowed,
      title: auditValue(RFI_COLS, 'title', row.title),
    });
    await ctx.emit('projects.rfi_submittal.created', {
      projectId: project.id,
      rfiSubmittalId: row.id,
      seqNo: row.seq_no,
      code: row.code,
      kind: row.kind,
      discipline: row.discipline,
      ballInCourt: row.ball_in_court,
      status: row.status,
    });

    return { item: item!, summary };
  },
});

export const projectRfiSubmittalUpdate = defineCommand({
  name: 'projects.rfi_submittal.update',
  input: zProjectRfiSubmittalUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_rfi_submittal', [
      'code',
      'title',
      'description',
      'discipline',
      'status',
      'priority',
      'due_on',
      'cost_impact',
      'cost_impact_amount',
      'cost_impact_currency',
      'schedule_impact_days',
      'spec_section',
      'location',
      'assignee_user_id',
      'drawing_id',
      'milestone_id',
      'task_id',
      'portal_visible',
      'portal_decision_allowed',
      'decided_by_name',
      'decided_by_user_id',
      'decided_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_rfi_submittal_entry', [
      'org_id',
      'project_id',
      'rfi_submittal_id',
      'entry_kind',
      'body',
      'portal_visible',
      'tainted',
      'actor_user_id',
      'created_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectRfiSubmittalMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadRfiProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_rfi_submittal')
      .select(RFI_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.rfiSubmittalId)
      .forUpdate()
      .executeTakeFirst()) as RawRfiRow | undefined;
    if (!existing) throw rfiNotFound();

    assertExpectedUpdatedAt(existing.updated_at, input.expectedUpdatedAt);
    if (TERMINAL_STATUSES.has(existing.status)) {
      throw rfiImmutable();
    }

    const nextStatus = input.status ?? existing.status;
    const nextPortalVisible = input.portalVisible ?? existing.portal_visible;
    let nextPortalDecisionAllowed =
      input.portalDecisionAllowed ?? existing.portal_decision_allowed;

    if (input.portalDecisionAllowed === undefined) {
      if (!nextPortalVisible || nextStatus === 'draft') {
        nextPortalDecisionAllowed = false;
      }
    }
    if (nextPortalDecisionAllowed && !nextPortalVisible) {
      throw new DomainError(
        'PROJECT_RFI_SUBMITTAL_PORTAL_VISIBILITY_REQUIRED',
        422,
        'Phải bật hiển thị trên cổng khách hàng trước khi cho phép khách hàng phê duyệt',
      );
    }
    if (nextPortalDecisionAllowed && nextStatus === 'draft') {
      throw new DomainError(
        'PROJECT_RFI_SUBMITTAL_DRAFT_DECISION_FORBIDDEN',
        422,
        'Không thể bật phê duyệt cổng khách hàng khi mục vẫn ở trạng thái nháp',
      );
    }

    const normalizedAmount =
      input.costImpactAmount !== undefined
        ? normalizeCostImpactAmount(input.costImpactAmount)
        : existing.cost_impact_amount;
    let nextCostAmount = normalizedAmount ?? null;
    let nextCostCurrency =
      input.costImpactCurrency !== undefined
        ? input.costImpactCurrency
        : existing.cost_impact_currency;
    let nextCostImpact = input.costImpact ?? existing.cost_impact;

    if (input.costImpact === false && nextCostAmount === null) {
      nextCostAmount = null;
      nextCostCurrency = null;
    } else if (input.costImpact === false && nextCostAmount !== null) {
      throw new DomainError(
        'PROJECT_RFI_SUBMITTAL_INVALID_COST_IMPACT',
        422,
        'Không thể vừa tắt ảnh hưởng chi phí vừa đặt số tiền ảnh hưởng',
      );
    }
    if (nextCostAmount === null) {
      nextCostCurrency = null;
    } else {
      if (nextCostCurrency === null) {
        throw new DomainError(
          'PROJECT_RFI_SUBMITTAL_INVALID_COST_IMPACT',
          422,
          'Vui lòng chọn loại tiền tệ khi nhập giá trị ảnh hưởng chi phí',
        );
      }
      nextCostImpact = true;
    }

    const isAlreadyDecided =
      DECISION_STATUSES.has(existing.status) || existing.decided_at !== null;
    const clearingRecordedDecision =
      input.status !== undefined &&
      input.status !== existing.status &&
      isAlreadyDecided;
    const isWithClientOnPortal =
      existing.portal_visible &&
      existing.status !== 'draft' &&
      existing.ball_in_court === 'client';

    const hasCostInput =
      input.costImpact !== undefined ||
      input.costImpactAmount !== undefined ||
      input.costImpactCurrency !== undefined;
    const hasSubstantiveChange =
      (input.code !== undefined && input.code !== existing.code) ||
      (input.title !== undefined && input.title !== existing.title) ||
      (input.description !== undefined && input.description !== existing.description) ||
      (input.discipline !== undefined && input.discipline !== existing.discipline) ||
      (input.specSection !== undefined && input.specSection !== existing.spec_section) ||
      (input.location !== undefined && input.location !== existing.location) ||
      (input.drawingId !== undefined && input.drawingId !== existing.drawing_id) ||
      (input.milestoneId !== undefined && input.milestoneId !== existing.milestone_id) ||
      (input.taskId !== undefined && input.taskId !== existing.task_id) ||
      (hasCostInput &&
        (nextCostImpact !== existing.cost_impact ||
          nextCostAmount !== existing.cost_impact_amount ||
          nextCostCurrency !== existing.cost_impact_currency)) ||
      (input.scheduleImpactDays !== undefined &&
        input.scheduleImpactDays !== existing.schedule_impact_days);

    if (
      isWithClientOnPortal &&
      (hasSubstantiveChange || input.portalVisible === false || input.status === 'draft')
    ) {
      throw new DomainError(
        'PROJECT_RFI_SUBMITTAL_IMMUTABLE',
        409,
        'Mục này đang ở phía khách hàng trên cổng. Vui lòng chuyển quyền xử lý về nội bộ trước khi chỉnh sửa nội dung hoặc ẩn khỏi cổng',
      );
    }

    if (isAlreadyDecided && !clearingRecordedDecision && hasSubstantiveChange) {
      throw new DomainError(
        'PROJECT_RFI_SUBMITTAL_ALREADY_DECIDED',
        409,
        'Mục này đã có quyết định phê duyệt. Vui lòng mở lại trạng thái trước khi chỉnh sửa nội dung',
      );
    }

    await assertLinkedReferences(ctx.trx, ctx.orgId, project.id, {
      assigneeUserId: input.assigneeUserId,
      drawingId: input.drawingId,
      milestoneId: input.milestoneId,
      taskId: input.taskId,
    });

    const nextTs = nextMonotonicTimestamp(ctx.now, existing.updated_at);
    let updated: RawRfiRow;
    try {
      updated = (await ctx.trx
        .updateTable('ludy_projects.project_rfi_submittal')
        .set({
          code: input.code ?? existing.code,
          title: input.title ?? existing.title,
          description: input.description ?? existing.description,
          discipline: input.discipline ?? existing.discipline,
          status: nextStatus,
          priority: input.priority ?? existing.priority,
          due_on: input.dueOn !== undefined ? input.dueOn : existing.due_on,
          cost_impact: nextCostImpact,
          cost_impact_amount: nextCostAmount,
          cost_impact_currency: nextCostCurrency,
          schedule_impact_days:
            input.scheduleImpactDays !== undefined
              ? input.scheduleImpactDays
              : existing.schedule_impact_days,
          spec_section: input.specSection ?? existing.spec_section,
          location: input.location ?? existing.location,
          assignee_user_id:
            input.assigneeUserId !== undefined ? input.assigneeUserId : existing.assignee_user_id,
          drawing_id: input.drawingId !== undefined ? input.drawingId : existing.drawing_id,
          milestone_id:
            input.milestoneId !== undefined ? input.milestoneId : existing.milestone_id,
          task_id: input.taskId !== undefined ? input.taskId : existing.task_id,
          portal_visible: nextPortalVisible,
          portal_decision_allowed: nextPortalDecisionAllowed,
          decided_by_name: clearingRecordedDecision ? null : existing.decided_by_name,
          decided_by_user_id: clearingRecordedDecision ? null : existing.decided_by_user_id,
          decided_at: clearingRecordedDecision ? null : existing.decided_at,
          updated_at: nextTs,
        })
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', existing.id)
        .returning(RFI_SELECT_COLS)
        .executeTakeFirstOrThrow()) as RawRfiRow;
    } catch (error) {
      mapLinkedRefConstraintError(error);
    }

    if (clearingRecordedDecision) {
      await ctx.trx
        .insertInto('ludy_projects.project_rfi_submittal_entry')
        .values({
          org_id: ctx.orgId,
          project_id: project.id,
          rfi_submittal_id: existing.id,
          entry_kind: 'status_change',
          body: `Chuyển trạng thái từ ${existing.status} sang ${nextStatus} và mở lại vòng phê duyệt`,
          portal_visible: nextPortalVisible && nextStatus !== 'draft',
          tainted: false,
          actor_user_id: userId,
          created_at: nextTs,
        })
        .execute();
    }

    const todayIso = utcDateIso(ctx.now);
    const [[item], summary] = await Promise.all([
      hydrateRfiBatch(ctx.trx, ctx.orgId, project.id, [updated], todayIso),
      loadProjectRfiSubmittalSummary(ctx.trx, ctx.orgId, project.id, todayIso),
    ]);

    ctx.audit({
      projectId: project.id,
      rfiSubmittalId: updated.id,
      code: updated.code,
      status: updated.status,
      discipline: updated.discipline,
      portalVisible: updated.portal_visible,
      portalDecisionAllowed: updated.portal_decision_allowed,
      reopened: clearingRecordedDecision,
      costImpact: updated.cost_impact,
      costImpactAmount: updated.cost_impact_amount,
      costImpactCurrency: updated.cost_impact_currency,
      scheduleImpactDays: updated.schedule_impact_days,
      drawingId: updated.drawing_id,
      milestoneId: updated.milestone_id,
      taskId: updated.task_id,
      title: auditValue(RFI_COLS, 'title', updated.title),
      description: auditValue(RFI_COLS, 'description', updated.description),
    });
    await ctx.emit('projects.rfi_submittal.updated', {
      projectId: project.id,
      rfiSubmittalId: updated.id,
      code: updated.code,
      status: updated.status,
      ballInCourt: updated.ball_in_court,
    });

    return { item: item!, summary };
  },
});

export const projectRfiSubmittalHandoff = defineCommand({
  name: 'projects.rfi_submittal.handoff',
  input: zProjectRfiSubmittalHandoffInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_rfi_submittal', [
      'ball_in_court',
      'status',
      'assignee_user_id',
      'due_on',
      'portal_visible',
      'portal_decision_allowed',
      'decided_by_name',
      'decided_by_user_id',
      'decided_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_rfi_submittal_entry', [
      'org_id',
      'project_id',
      'rfi_submittal_id',
      'entry_kind',
      'body',
      'from_ball_in_court',
      'to_ball_in_court',
      'portal_visible',
      'tainted',
      'actor_user_id',
      'created_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectRfiSubmittalEntryMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadRfiProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_rfi_submittal')
      .select(RFI_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.rfiSubmittalId)
      .forUpdate()
      .executeTakeFirst()) as RawRfiRow | undefined;
    if (!existing) throw rfiNotFound();

    assertExpectedUpdatedAt(existing.updated_at, input.expectedUpdatedAt);
    if (TERMINAL_STATUSES.has(existing.status)) {
      throw rfiImmutable();
    }

    await assertEntryCapNotReached(ctx.trx, ctx.orgId, project.id, existing.id);

    await assertLinkedReferences(ctx.trx, ctx.orgId, project.id, {
      assigneeUserId: input.assigneeUserId,
    });

    const nextPortalVisible = input.portalVisible ?? existing.portal_visible;
    let nextPortalDecisionAllowed =
      input.portalDecisionAllowed ?? existing.portal_decision_allowed;
    if (input.portalDecisionAllowed === undefined && !nextPortalVisible) {
      nextPortalDecisionAllowed = false;
    }
    if (nextPortalDecisionAllowed && !nextPortalVisible) {
      throw new DomainError(
        'PROJECT_RFI_SUBMITTAL_PORTAL_VISIBILITY_REQUIRED',
        422,
        'Phải bật hiển thị trên cổng khách hàng trước khi cho phép khách hàng phê duyệt',
      );
    }

    const nextStatus: ProjectRfiSubmittalStatusContract =
      input.status ??
      (existing.status === 'draft'
        ? 'open'
        : input.toBallInCourt === 'client' &&
            (existing.status === 'revise_resubmit' || existing.status === 'rejected')
          ? 'in_review'
          : existing.status);

    // When re-opening a previously decided item into an active non-decision state
    // (open/in_review/answered), clear prior decision fields on the header so attribution
    // stays truthful and Client Portal can accept a fresh sign-off while preserving full
    // append-only decision history in project_rfi_submittal_entry.
    const reopeningForClientDecision =
      (DECISION_STATUSES.has(existing.status) || existing.decided_at !== null) &&
      !DECISION_STATUSES.has(nextStatus);

    const nextTs = nextMonotonicTimestamp(ctx.now, existing.updated_at);
    const entryRow = (await ctx.trx
      .insertInto('ludy_projects.project_rfi_submittal_entry')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        rfi_submittal_id: existing.id,
        entry_kind: 'handoff',
        body: input.note,
        from_ball_in_court: existing.ball_in_court,
        to_ball_in_court: input.toBallInCourt,
        portal_visible: nextPortalVisible && input.portalVisibleEntry,
        tainted: false,
        actor_user_id: userId,
        created_at: nextTs,
      })
      .returning(ENTRY_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawEntryRow;

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_rfi_submittal')
      .set({
        ball_in_court: input.toBallInCourt,
        status: nextStatus,
        assignee_user_id:
          input.assigneeUserId !== undefined ? input.assigneeUserId : existing.assignee_user_id,
        due_on: input.dueOn !== undefined ? input.dueOn : existing.due_on,
        portal_visible: nextPortalVisible,
        portal_decision_allowed: nextPortalDecisionAllowed,
        decided_by_name: reopeningForClientDecision ? null : existing.decided_by_name,
        decided_by_user_id: reopeningForClientDecision ? null : existing.decided_by_user_id,
        decided_at: reopeningForClientDecision ? null : existing.decided_at,
        updated_at: nextTs,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(RFI_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawRfiRow;

    const todayIso = utcDateIso(ctx.now);
    const [[item], summary, profiles] = await Promise.all([
      hydrateRfiBatch(ctx.trx, ctx.orgId, project.id, [updated], todayIso),
      loadProjectRfiSubmittalSummary(ctx.trx, ctx.orgId, project.id, todayIso),
      memberProfilesMap(ctx.trx, [userId]),
    ]);

    ctx.audit({
      projectId: project.id,
      rfiSubmittalId: updated.id,
      entryId: entryRow.id,
      code: updated.code,
      fromBallInCourt: existing.ball_in_court,
      toBallInCourt: updated.ball_in_court,
      status: updated.status,
      body: auditValue(ENTRY_COLS, 'body', entryRow.body),
    });
    await ctx.emit('projects.rfi_submittal.handed_off', {
      projectId: project.id,
      rfiSubmittalId: updated.id,
      entryId: entryRow.id,
      code: updated.code,
      fromBallInCourt: existing.ball_in_court,
      toBallInCourt: updated.ball_in_court,
      status: updated.status,
    });

    return {
      item: item!,
      entry: hydrateEntry(entryRow, profiles),
      summary,
    };
  },
});

export const projectRfiSubmittalEntryAdd = defineCommand({
  name: 'projects.rfi_submittal.entry_add',
  input: zProjectRfiSubmittalEntryAddInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_rfi_submittal', [
      'ball_in_court',
      'status',
      'decided_by_name',
      'decided_by_user_id',
      'decided_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_rfi_submittal_entry', [
      'org_id',
      'project_id',
      'rfi_submittal_id',
      'entry_kind',
      'body',
      'decision',
      'portal_visible',
      'tainted',
      'actor_user_id',
      'created_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectRfiSubmittalEntryMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadRfiProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_rfi_submittal')
      .select(RFI_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.rfiSubmittalId)
      .forUpdate()
      .executeTakeFirst()) as RawRfiRow | undefined;
    if (!existing) throw rfiNotFound();

    assertExpectedUpdatedAt(existing.updated_at, input.expectedUpdatedAt);
    if (TERMINAL_STATUSES.has(existing.status)) {
      throw rfiImmutable();
    }
    if (input.decision !== undefined && existing.status === 'draft') {
      throw new DomainError(
        'PROJECT_RFI_SUBMITTAL_DRAFT_DECISION_FORBIDDEN',
        409,
        'Cần chuyển phiếu RFI hoặc hồ sơ trình duyệt khỏi trạng thái nháp trước khi ghi nhận quyết định duyệt',
      );
    }
    if (
      input.decision !== undefined &&
      (DECISION_STATUSES.has(existing.status) || existing.decided_at !== null)
    ) {
      throw new DomainError(
        'PROJECT_RFI_SUBMITTAL_ALREADY_DECIDED',
        409,
        'Mục này đã có quyết định phê duyệt. Vui lòng mở lại trạng thái trước khi ghi nhận quyết định mới',
      );
    }

    await assertEntryCapNotReached(ctx.trx, ctx.orgId, project.id, existing.id);

    const portalVisible = input.entryKind === 'internal_note' ? false : input.portalVisible;
    const nextTs = nextMonotonicTimestamp(ctx.now, existing.updated_at);
    const profiles = await memberProfilesMap(ctx.trx, [userId]);
    const safeActorName = safePublicMemberName(
      profiles,
      userId,
      'Thành viên dự án',
      PROJECT_RFI_SUBMITTAL_DECIDED_BY_NAME_MAX,
    );

    const entryRow = (await ctx.trx
      .insertInto('ludy_projects.project_rfi_submittal_entry')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        rfi_submittal_id: existing.id,
        entry_kind: input.entryKind,
        body: input.body,
        decision: input.decision ?? null,
        portal_visible: portalVisible,
        tainted: false,
        actor_user_id: userId,
        created_at: nextTs,
      })
      .returning(ENTRY_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawEntryRow;

    const headerUpdate: {
      ball_in_court?: ProjectRfiSubmittalBallInCourtContract;
      status?: ProjectRfiSubmittalStatusContract;
      decided_by_name?: string | null;
      decided_by_user_id?: string | null;
      decided_at?: Date | null;
      updated_at: Date;
    } = { updated_at: nextTs };

    if (input.decision !== undefined) {
      headerUpdate.ball_in_court = 'internal';
      headerUpdate.status = input.decision;
      headerUpdate.decided_by_user_id = userId;
      headerUpdate.decided_by_name = safeActorName;
      headerUpdate.decided_at = nextTs;
    }

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_rfi_submittal')
      .set(headerUpdate)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(RFI_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawRfiRow;

    const todayIso = utcDateIso(ctx.now);
    const [[item], summary] = await Promise.all([
      hydrateRfiBatch(ctx.trx, ctx.orgId, project.id, [updated], todayIso),
      loadProjectRfiSubmittalSummary(ctx.trx, ctx.orgId, project.id, todayIso),
    ]);

    ctx.audit({
      projectId: project.id,
      rfiSubmittalId: updated.id,
      entryId: entryRow.id,
      code: updated.code,
      entryKind: entryRow.entry_kind,
      decision: entryRow.decision,
      portalVisible: entryRow.portal_visible,
      body: auditValue(ENTRY_COLS, 'body', entryRow.body),
    });
    await ctx.emit('projects.rfi_submittal.entry_added', {
      projectId: project.id,
      rfiSubmittalId: updated.id,
      entryId: entryRow.id,
      code: updated.code,
      entryKind: entryRow.entry_kind,
      decision: entryRow.decision,
    });

    return {
      item: item!,
      entry: hydrateEntry(entryRow, profiles),
      summary,
    };
  },
});

export const projectRfiSubmittalClose = defineCommand({
  name: 'projects.rfi_submittal.close',
  input: zProjectRfiSubmittalCloseInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_rfi_submittal', [
      'status',
      'ball_in_court',
      'portal_decision_allowed',
      'closed_by',
      'closed_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_rfi_submittal_entry', [
      'org_id',
      'project_id',
      'rfi_submittal_id',
      'entry_kind',
      'body',
      'from_ball_in_court',
      'to_ball_in_court',
      'portal_visible',
      'tainted',
      'actor_user_id',
      'created_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectRfiSubmittalEntryMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadRfiProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_rfi_submittal')
      .select(RFI_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.rfiSubmittalId)
      .forUpdate()
      .executeTakeFirst()) as RawRfiRow | undefined;
    if (!existing) throw rfiNotFound();

    assertExpectedUpdatedAt(existing.updated_at, input.expectedUpdatedAt);
    if (TERMINAL_STATUSES.has(existing.status)) {
      throw rfiImmutable();
    }

    const nextTs = nextMonotonicTimestamp(ctx.now, existing.updated_at);
    const closeBody = input.note.length > 0 ? input.note : 'Closed item';

    // Insert the closing audit entry BEFORE transitioning the header to closed,
    // because project_rfi_submittal_entry_parent_mutable rejects inserts onto closed parents.
    const entryRow = (await ctx.trx
      .insertInto('ludy_projects.project_rfi_submittal_entry')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        rfi_submittal_id: existing.id,
        entry_kind: 'status_change',
        body: closeBody,
        from_ball_in_court: existing.ball_in_court,
        to_ball_in_court: 'closed',
        portal_visible: existing.portal_visible && input.portalVisibleEntry,
        tainted: false,
        actor_user_id: userId,
        created_at: nextTs,
      })
      .returning(ENTRY_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawEntryRow;

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_rfi_submittal')
      .set({
        status: 'closed',
        ball_in_court: 'closed',
        portal_decision_allowed: false,
        closed_by: userId,
        closed_at: nextTs,
        updated_at: nextTs,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(RFI_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawRfiRow;

    const todayIso = utcDateIso(ctx.now);
    const [[item], summary, profiles] = await Promise.all([
      hydrateRfiBatch(ctx.trx, ctx.orgId, project.id, [updated], todayIso),
      loadProjectRfiSubmittalSummary(ctx.trx, ctx.orgId, project.id, todayIso),
      memberProfilesMap(ctx.trx, [userId]),
    ]);

    ctx.audit({
      projectId: project.id,
      rfiSubmittalId: updated.id,
      entryId: entryRow.id,
      code: updated.code,
      previousStatus: existing.status,
      status: 'closed',
      body: auditValue(ENTRY_COLS, 'body', entryRow.body),
    });
    await ctx.emit('projects.rfi_submittal.closed', {
      projectId: project.id,
      rfiSubmittalId: updated.id,
      code: updated.code,
      kind: updated.kind,
    });

    return {
      item: item!,
      entry: hydrateEntry(entryRow, profiles),
      summary,
    };
  },
});

export const projectRfiSubmittalVoid = defineCommand({
  name: 'projects.rfi_submittal.void',
  input: zProjectRfiSubmittalVoidInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_rfi_submittal', [
      'status',
      'ball_in_court',
      'portal_decision_allowed',
      'voided_by',
      'voided_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_rfi_submittal_entry', [
      'org_id',
      'project_id',
      'rfi_submittal_id',
      'entry_kind',
      'body',
      'from_ball_in_court',
      'to_ball_in_court',
      'portal_visible',
      'tainted',
      'actor_user_id',
      'created_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectRfiSubmittalEntryMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadRfiProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_rfi_submittal')
      .select(RFI_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.rfiSubmittalId)
      .forUpdate()
      .executeTakeFirst()) as RawRfiRow | undefined;
    if (!existing) throw rfiNotFound();

    assertExpectedUpdatedAt(existing.updated_at, input.expectedUpdatedAt);
    if (TERMINAL_STATUSES.has(existing.status)) {
      throw rfiImmutable();
    }

    const nextTs = nextMonotonicTimestamp(ctx.now, existing.updated_at);

    // Insert the void audit entry BEFORE transitioning the header to void,
    // because project_rfi_submittal_entry_parent_mutable rejects inserts onto void parents.
    const entryRow = (await ctx.trx
      .insertInto('ludy_projects.project_rfi_submittal_entry')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        rfi_submittal_id: existing.id,
        entry_kind: 'status_change',
        body: input.reason,
        from_ball_in_court: existing.ball_in_court,
        to_ball_in_court: 'closed',
        portal_visible: false,
        tainted: false,
        actor_user_id: userId,
        created_at: nextTs,
      })
      .returning(ENTRY_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawEntryRow;

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_rfi_submittal')
      .set({
        status: 'void',
        ball_in_court: 'closed',
        portal_decision_allowed: false,
        voided_by: userId,
        voided_at: nextTs,
        updated_at: nextTs,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(RFI_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawRfiRow;

    const todayIso = utcDateIso(ctx.now);
    const [[item], summary, profiles] = await Promise.all([
      hydrateRfiBatch(ctx.trx, ctx.orgId, project.id, [updated], todayIso),
      loadProjectRfiSubmittalSummary(ctx.trx, ctx.orgId, project.id, todayIso),
      memberProfilesMap(ctx.trx, [userId]),
    ]);

    ctx.audit({
      projectId: project.id,
      rfiSubmittalId: updated.id,
      entryId: entryRow.id,
      code: updated.code,
      previousStatus: existing.status,
      status: 'void',
      reason: auditValue(ENTRY_COLS, 'body', entryRow.body),
    });
    await ctx.emit('projects.rfi_submittal.voided', {
      projectId: project.id,
      rfiSubmittalId: updated.id,
      code: updated.code,
      kind: updated.kind,
    });

    return {
      item: item!,
      entry: hydrateEntry(entryRow, profiles),
      summary,
    };
  },
});

export const projectRfiSubmittalQueries = [
  projectRfiSubmittalList,
  projectRfiSubmittalGet,
] as const;

export const projectRfiSubmittalCommands = [
  projectRfiSubmittalCreate,
  projectRfiSubmittalUpdate,
  projectRfiSubmittalHandoff,
  projectRfiSubmittalEntryAdd,
  projectRfiSubmittalClose,
  projectRfiSubmittalVoid,
] as const;
