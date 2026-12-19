// SPDX-License-Identifier: AGPL-3.0-only
// Projects Scope Change Orders (#10401, Wave 33B Slice 1).
// One write path: every state transition runs through Runtime.execute() with consistent
// lock order (project -> project_change_order -> project_milestone), decimal.js arithmetic,
// non-manager money redaction, and explicit human-approved application into project budget,
// hours, target date, and optional Wave 28A billable milestone.
import { sql } from 'kysely';
import {
  PROJECT_CHANGE_ORDERS_MAX,
  PROJECT_CHANGE_ORDER_AMOUNT_DELTA_MAX_ABS,
  PROJECT_CHANGE_ORDER_DECIDED_BY_NAME_MAX,
  PROJECT_MILESTONES_ACTIVE_MAX,
  PROJECT_MILESTONE_DESCRIPTION_MAX,
  PROJECT_MILESTONE_NAME_MAX,
  auditValue,
  tableWrite,
  zProjectChangeOrderApplyInput,
  zProjectChangeOrderCancelInput,
  zProjectChangeOrderCreateInput,
  zProjectChangeOrderGetInput,
  zProjectChangeOrderListInput,
  zProjectChangeOrderRecordInternalDecisionInput,
  zProjectChangeOrderSendToPortalInput,
  zProjectChangeOrderUpdateInput,
  type ProjectBudgetCurrency,
  type ProjectChangeOrderApplyResult,
  type ProjectChangeOrderApprovedVia,
  type ProjectChangeOrderGetResult,
  type ProjectChangeOrderItem,
  type ProjectChangeOrderListResult,
  type ProjectChangeOrderMutateResult,
  type ProjectChangeOrderStatus,
  type ProjectChangeOrderTotals,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { projectsManifest } from './manifest.ts';
import { nextMilestoneSortKey } from './milestones.ts';
import {
  READERS,
  WRITERS,
  assertCanManage,
  assertNotArchived,
  canManageProject,
  descriptionOf,
  formatBudgetDecimalOutput,
  loadProject,
  syncProjectCostAlertStateOnly,
  userOf,
  type Trx,
} from './shared.ts';

const TABLES = projectsManifest.tables;
const CHANGE_ORDER_COLS = TABLES.ludy_projects.project_change_order;
const MILESTONE_COLS = TABLES.ludy_projects.project_milestone;
const AMOUNT_DELTA_MAX_ABS = new Decimal(PROJECT_CHANGE_ORDER_AMOUNT_DELTA_MAX_ABS);
const PROJECT_BUDGET_AMOUNT_MAX = new Decimal('9999999999999999.99');
const PROJECT_BUDGET_HOURS_MAX = new Decimal('99999999.99');

const projectTarget = (input: { projectId: string }) => ({ type: 'projects.project', id: input.projectId });
const changeOrderNotFound = () =>
  new DomainError('CHANGE_ORDER_NOT_FOUND', 404, 'Không tìm thấy phụ lục thay đổi phạm vi này trong dự án');

const CHANGE_ORDER_SELECT_COLUMNS = [
  'id',
  'project_id',
  'seq_no',
  'code',
  'title',
  'description',
  'amount_delta',
  'hours_delta_minutes',
  'schedule_delta_days',
  'status',
  'portal_link_id',
  'approved_via',
  'esign_envelope_id',
  'decision_note',
  'decided_by_name',
  'decided_by_user_id',
  'decided_at',
  'applied_milestone_id',
  'applied_by',
  'applied_at',
  'tainted',
  'created_by',
  'created_at',
  'updated_at',
] as const;

interface ChangeOrderRow {
  id: string;
  project_id: string;
  seq_no: number;
  code: string;
  title: string;
  description: string | null;
  amount_delta: string;
  hours_delta_minutes: number;
  schedule_delta_days: number;
  status: ProjectChangeOrderStatus;
  portal_link_id: string | null;
  approved_via: ProjectChangeOrderApprovedVia | null;
  esign_envelope_id: string | null;
  decision_note: string | null;
  decided_by_name: string | null;
  decided_by_user_id: string | null;
  decided_at: Date | string | null;
  applied_milestone_id: string | null;
  applied_by: string | null;
  applied_at: Date | string | null;
  tainted: boolean;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface SignEnvelopeLookupResult {
  envelope: {
    id: string;
    status: string;
  };
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toIsoOrNull(value: Date | string | null): string | null {
  return value === null ? null : toIso(value);
}

function formatMoney2(value: InstanceType<typeof Decimal>): string {
  const rounded = value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return rounded.isZero() ? '0.00' : rounded.toFixed(2);
}

function normalizeAmountDeltaInput(value: string | undefined): string {
  if (value === undefined) return '0.00';
  let parsed: InstanceType<typeof Decimal>;
  try {
    parsed = money(value);
  } catch {
    throw new DomainError('CHANGE_ORDER_INVALID_AMOUNT', 422, 'Giá trị chênh lệch ngân sách không hợp lệ');
  }
  if (!parsed.isFinite() || parsed.abs().greaterThan(AMOUNT_DELTA_MAX_ABS)) {
    throw new DomainError('CHANGE_ORDER_INVALID_AMOUNT', 422, 'Giá trị chênh lệch ngân sách vượt giới hạn cho phép');
  }
  return formatMoney2(parsed);
}

function shiftLocalDate(isoDate: string, deltaDays: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) {
    throw new DomainError('CHANGE_ORDER_INVALID_SCHEDULE', 422, 'Ngày mục tiêu dự án không đúng định dạng YYYY-MM-DD');
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const shifted = new Date(Date.UTC(year, month - 1, day + deltaDays));
  const outYear = shifted.getUTCFullYear();
  if (Number.isNaN(shifted.getTime()) || outYear < 1900 || outYear > 9999) {
    throw new DomainError('CHANGE_ORDER_INVALID_SCHEDULE', 422, 'Ngày mục tiêu sau điều chỉnh nằm ngoài phạm vi hợp lệ');
  }
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(shifted.getUTCDate()).padStart(2, '0');
  return `${String(outYear).padStart(4, '0')}-${mm}-${dd}`;
}

function toChangeOrderItem(
  row: ChangeOrderRow,
  currency: ProjectBudgetCurrency,
  includeMoney: boolean,
): ProjectChangeOrderItem {
  return {
    id: row.id,
    projectId: row.project_id,
    seqNo: row.seq_no,
    code: row.code,
    title: row.title,
    description: row.description,
    amountDelta: includeMoney ? formatMoney2(money(row.amount_delta)) : null,
    currency,
    hoursDeltaMinutes: row.hours_delta_minutes,
    scheduleDeltaDays: row.schedule_delta_days,
    status: row.status,
    portalLinkId: row.portal_link_id,
    approvedVia: row.approved_via,
    esignEnvelopeId: row.esign_envelope_id,
    decisionNote: row.decision_note,
    decidedByName: row.decided_by_name,
    decidedByUserId: row.decided_by_user_id,
    decidedAt: toIsoOrNull(row.decided_at),
    appliedMilestoneId: row.applied_milestone_id,
    appliedBy: row.applied_by,
    appliedAt: toIsoOrNull(row.applied_at),
    tainted: row.tainted,
    createdBy: row.created_by,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function computeTotals(rows: readonly ChangeOrderRow[], includeMoney: boolean): ProjectChangeOrderTotals {
  let draftCount = 0;
  let sentCount = 0;
  let approvedCount = 0;
  let declinedCount = 0;
  let appliedCount = 0;
  let cancelledCount = 0;
  let pendingDec = money('0');
  let approvedDec = money('0');
  let appliedDec = money('0');
  let appliedHoursDeltaMinutes = 0;
  let appliedScheduleDeltaDays = 0;

  for (const row of rows) {
    const amt = money(row.amount_delta);
    switch (row.status) {
      case 'draft':
        draftCount += 1;
        pendingDec = pendingDec.plus(amt);
        break;
      case 'sent':
        sentCount += 1;
        pendingDec = pendingDec.plus(amt);
        break;
      case 'approved':
        approvedCount += 1;
        approvedDec = approvedDec.plus(amt);
        break;
      case 'declined':
        declinedCount += 1;
        break;
      case 'applied':
        appliedCount += 1;
        appliedDec = appliedDec.plus(amt);
        appliedHoursDeltaMinutes += row.hours_delta_minutes;
        appliedScheduleDeltaDays += row.schedule_delta_days;
        break;
      case 'cancelled':
        cancelledCount += 1;
        break;
    }
  }

  return {
    totalCount: rows.length,
    draftCount,
    sentCount,
    approvedCount,
    declinedCount,
    appliedCount,
    cancelledCount,
    pendingAmountDelta: includeMoney ? formatMoney2(pendingDec) : null,
    approvedAmountDelta: includeMoney ? formatMoney2(approvedDec) : null,
    appliedAmountDelta: includeMoney ? formatMoney2(appliedDec) : null,
    netApprovedAmountDelta: includeMoney ? formatMoney2(approvedDec.plus(appliedDec)) : null,
    appliedHoursDeltaMinutes,
    appliedScheduleDeltaDays,
  };
}

async function loadChangeOrder(
  trx: Trx,
  orgId: string,
  projectId: string,
  changeOrderId: string,
  lock = false,
): Promise<ChangeOrderRow> {
  let q = trx
    .selectFrom('ludy_projects.project_change_order')
    .select(CHANGE_ORDER_SELECT_COLUMNS)
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('id', '=', changeOrderId);
  if (lock) q = q.forUpdate();
  const row = (await q.executeTakeFirst()) as ChangeOrderRow | undefined;
  if (!row) throw changeOrderNotFound();
  return row;
}

async function assertActivePortalLinkForProject(
  trx: Trx,
  orgId: string,
  projectId: string,
  portalLinkId: string,
  now: Date,
  lock: boolean | 'share' = false,
): Promise<void> {
  let q = trx
    .selectFrom('ludy_projects.portal_link')
    .select(['id', 'revoked_at', 'expires_at'])
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('id', '=', portalLinkId);
  if (lock === true) q = q.forUpdate();
  else if (lock === 'share') q = q.forShare();
  const link = await q.executeTakeFirst();
  if (!link) {
    throw new DomainError('PORTAL_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết cổng khách hàng này trong dự án');
  }
  if (link.revoked_at !== null || new Date(link.expires_at).getTime() <= now.getTime()) {
    throw new DomainError(
      'CHANGE_ORDER_PORTAL_LINK_INACTIVE',
      409,
      'Liên kết cổng khách hàng đã bị thu hồi hoặc đã hết hạn',
    );
  }
}

async function isSignModuleActive(ctx: Pick<QueryContext, 'installed' | 'appEnabled'>): Promise<boolean> {
  if (!ctx.installed('sign')) return false;
  if (ctx.appEnabled && !(await ctx.appEnabled('sign'))) return false;
  return true;
}

async function resolveCallerDisplayName(trx: Trx, userId: string): Promise<string> {
  const row = await trx
    .selectFrom('ludy_kernel.user_profile')
    .select(['display_name', 'email'])
    .where('user_id', '=', userId)
    .executeTakeFirst();
  const raw = row?.display_name?.trim() || row?.email?.trim() || 'Member';
  return raw.slice(0, PROJECT_CHANGE_ORDER_DECIDED_BY_NAME_MAX);
}

function deduplicateDefaultMilestoneName(
  code: string,
  title: string,
  activeLowerNames: ReadonlySet<string>,
): string {
  const rawBase = `${code}: ${title}`.trim().normalize('NFC');
  const base = rawBase.slice(0, PROJECT_MILESTONE_NAME_MAX).trimEnd();
  if (!activeLowerNames.has(base.toLowerCase())) return base;
  for (let n = 2; n <= PROJECT_MILESTONES_ACTIVE_MAX + 2; n += 1) {
    const suffix = ` (${n})`;
    const candidate = `${base.slice(0, Math.max(1, PROJECT_MILESTONE_NAME_MAX - suffix.length)).trimEnd()}${suffix}`;
    if (!activeLowerNames.has(candidate.toLowerCase())) return candidate;
  }
  const fallbackSuffix = ` #${PROJECT_MILESTONES_ACTIVE_MAX + 3}`;
  return `${base.slice(0, Math.max(1, PROJECT_MILESTONE_NAME_MAX - fallbackSuffix.length)).trimEnd()}${fallbackSuffix}`;
}

export const projectChangeOrderList = defineQuery({
  name: 'projects.change_order.list',
  input: zProjectChangeOrderListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectChangeOrderListResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const isManager = canManageProject(ctx.role, userId, project.owner_user_id);

    const allRows = (await ctx.trx
      .selectFrom('ludy_projects.project_change_order')
      .select(CHANGE_ORDER_SELECT_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .orderBy('seq_no', 'asc')
      .orderBy('id', 'asc')
      .execute()) as ChangeOrderRow[];

    const totals = computeTotals(allRows, isManager);
    const filtered = input.status !== undefined ? allRows.filter((r) => r.status === input.status) : allRows;

    return {
      items: filtered.map((r) => toChangeOrderItem(r, project.budget_currency, isManager)),
      totals,
      currency: project.budget_currency,
      moneyVisible: isManager,
    };
  },
});

export const projectChangeOrderGet = defineQuery({
  name: 'projects.change_order.get',
  input: zProjectChangeOrderGetInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectChangeOrderGetResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const isManager = canManageProject(ctx.role, userId, project.owner_user_id);
    const row = await loadChangeOrder(ctx.trx, ctx.orgId, project.id, input.changeOrderId, false);
    return {
      changeOrder: toChangeOrderItem(row, project.budget_currency, isManager),
      currency: project.budget_currency,
      moneyVisible: isManager,
    };
  },
});

export const projectChangeOrderCreate = defineCommand({
  name: 'projects.change_order.create',
  input: zProjectChangeOrderCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_change_order', [
      'org_id',
      'id',
      'project_id',
      'seq_no',
      'code',
      'title',
      'description',
      'amount_delta',
      'hours_delta_minutes',
      'schedule_delta_days',
      'status',
      'portal_link_id',
      'tainted',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectChangeOrderMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const amountDelta = normalizeAmountDeltaInput(input.amountDelta);
    const hoursDeltaMinutes = input.hoursDeltaMinutes ?? 0;
    const scheduleDeltaDays = input.scheduleDeltaDays ?? 0;
    const portalLinkId = input.portalLinkId ?? null;
    if (portalLinkId !== null) {
      await assertActivePortalLinkForProject(ctx.trx, ctx.orgId, project.id, portalLinkId, ctx.now, 'share');
    }

    const { rows: statsRows } = await sql<{ cnt: number; max_seq: number }>`
      SELECT pg_catalog.count(*)::int AS cnt,
             COALESCE(pg_catalog.max(seq_no), 0)::int AS max_seq
        FROM ludy_projects.project_change_order
       WHERE org_id = ${ctx.orgId}::uuid
         AND project_id = ${project.id}::uuid
    `.execute(ctx.trx);
    const stats = statsRows[0] ?? { cnt: 0, max_seq: 0 };
    if (stats.cnt >= PROJECT_CHANGE_ORDERS_MAX) {
      throw new DomainError(
        'CHANGE_ORDER_LIMIT_REACHED',
        422,
        `Mỗi dự án chỉ hỗ trợ tối đa ${PROJECT_CHANGE_ORDERS_MAX} phụ lục thay đổi phạm vi`,
      );
    }

    const seqNo = stats.max_seq + 1;
    const code = `CO-${String(seqNo).padStart(3, '0')}`;
    const title = input.title.trim();
    const description = descriptionOf(input.description);

    const inserted = (await ctx.trx
      .insertInto('ludy_projects.project_change_order')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        seq_no: seqNo,
        code,
        title,
        description,
        amount_delta: amountDelta,
        hours_delta_minutes: hoursDeltaMinutes,
        schedule_delta_days: scheduleDeltaDays,
        status: 'draft',
        portal_link_id: portalLinkId,
        tainted: true,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(CHANGE_ORDER_SELECT_COLUMNS)
      .executeTakeFirstOrThrow()) as ChangeOrderRow;

    ctx.audit({
      projectId: project.id,
      changeOrderId: inserted.id,
      code: inserted.code,
      seqNo: inserted.seq_no,
      title: auditValue(CHANGE_ORDER_COLS, 'title', inserted.title),
      description: auditValue(CHANGE_ORDER_COLS, 'description', inserted.description),
      amountDelta: inserted.amount_delta,
      hoursDeltaMinutes: inserted.hours_delta_minutes,
      scheduleDeltaDays: inserted.schedule_delta_days,
      portalLinkId: inserted.portal_link_id,
    });

    return { changeOrder: toChangeOrderItem(inserted, project.budget_currency, true) };
  },
});

export const projectChangeOrderUpdate = defineCommand({
  name: 'projects.change_order.update',
  input: zProjectChangeOrderUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_change_order', [
      'title',
      'description',
      'amount_delta',
      'hours_delta_minutes',
      'schedule_delta_days',
      'portal_link_id',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectChangeOrderMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await loadChangeOrder(ctx.trx, ctx.orgId, project.id, input.changeOrderId, true);
    if (existing.status !== 'draft') {
      throw new DomainError(
        'CHANGE_ORDER_NOT_DRAFT',
        409,
        'Chỉ có thể chỉnh sửa phụ lục khi đang ở trạng thái nháp',
      );
    }

    const patch: {
      title?: string;
      description?: string | null;
      amount_delta?: string;
      hours_delta_minutes?: number;
      schedule_delta_days?: number;
      portal_link_id?: string | null;
      updated_at: Date;
    } = {
      updated_at: ctx.now,
    };

    if (input.title !== undefined) patch.title = input.title.trim();
    if (input.description !== undefined) patch.description = descriptionOf(input.description);
    if (input.amountDelta !== undefined) patch.amount_delta = normalizeAmountDeltaInput(input.amountDelta);
    if (input.hoursDeltaMinutes !== undefined) patch.hours_delta_minutes = input.hoursDeltaMinutes;
    if (input.scheduleDeltaDays !== undefined) patch.schedule_delta_days = input.scheduleDeltaDays;
    if (input.portalLinkId !== undefined) {
      if (input.portalLinkId !== null) {
        await assertActivePortalLinkForProject(ctx.trx, ctx.orgId, project.id, input.portalLinkId, ctx.now, 'share');
      }
      patch.portal_link_id = input.portalLinkId;
    }

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_change_order')
      .set(patch)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(CHANGE_ORDER_SELECT_COLUMNS)
      .executeTakeFirstOrThrow()) as ChangeOrderRow;

    ctx.audit({
      projectId: project.id,
      changeOrderId: updated.id,
      code: updated.code,
      ...(input.title !== undefined ? { title: auditValue(CHANGE_ORDER_COLS, 'title', updated.title) } : {}),
      ...(input.description !== undefined
        ? { description: auditValue(CHANGE_ORDER_COLS, 'description', updated.description) }
        : {}),
      ...(input.amountDelta !== undefined ? { amountDelta: updated.amount_delta } : {}),
      ...(input.hoursDeltaMinutes !== undefined ? { hoursDeltaMinutes: updated.hours_delta_minutes } : {}),
      ...(input.scheduleDeltaDays !== undefined ? { scheduleDeltaDays: updated.schedule_delta_days } : {}),
      ...(input.portalLinkId !== undefined ? { portalLinkId: updated.portal_link_id } : {}),
    });

    return { changeOrder: toChangeOrderItem(updated, project.budget_currency, true) };
  },
});

export const projectChangeOrderSendToPortal = defineCommand({
  name: 'projects.change_order.send_to_portal',
  input: zProjectChangeOrderSendToPortalInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_change_order', [
      'portal_link_id',
      'status',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectChangeOrderMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await loadChangeOrder(ctx.trx, ctx.orgId, project.id, input.changeOrderId, true);
    if (existing.status !== 'draft') {
      throw new DomainError(
        'CHANGE_ORDER_NOT_DRAFT',
        409,
        'Chỉ có thể gửi phụ lục từ trạng thái nháp lên cổng khách hàng',
      );
    }

    const portalLinkId = input.portalLinkId ?? existing.portal_link_id;
    if (portalLinkId === null) {
      throw new DomainError(
        'CHANGE_ORDER_PORTAL_LINK_REQUIRED',
        422,
        'Cần chọn liên kết cổng khách hàng đang hoạt động trước khi gửi phụ lục',
      );
    }
    await assertActivePortalLinkForProject(ctx.trx, ctx.orgId, project.id, portalLinkId, ctx.now, 'share');

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_change_order')
      .set({
        portal_link_id: portalLinkId,
        status: 'sent',
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(CHANGE_ORDER_SELECT_COLUMNS)
      .executeTakeFirstOrThrow()) as ChangeOrderRow;

    ctx.audit({
      projectId: project.id,
      changeOrderId: updated.id,
      code: updated.code,
      portalLinkId: updated.portal_link_id,
      status: updated.status,
    });

    return { changeOrder: toChangeOrderItem(updated, project.budget_currency, true) };
  },
});

export const projectChangeOrderRecordInternalDecision = defineCommand({
  name: 'projects.change_order.record_internal_decision',
  input: zProjectChangeOrderRecordInternalDecisionInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_change_order', [
      'status',
      'portal_link_id',
      'approved_via',
      'esign_envelope_id',
      'decision_note',
      'decided_by_name',
      'decided_by_user_id',
      'decided_by_email_hash',
      'decided_at',
      'tainted',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectChangeOrderMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await loadChangeOrder(ctx.trx, ctx.orgId, project.id, input.changeOrderId, true);
    if (existing.status === 'applied') {
      throw new DomainError(
        'CHANGE_ORDER_ALREADY_APPLIED',
        409,
        'Phụ lục đã được áp dụng vào dự án nên không thể ghi nhận quyết định lại',
      );
    }
    if (existing.status === 'cancelled') {
      throw new DomainError(
        'CHANGE_ORDER_ALREADY_CANCELLED',
        409,
        'Phụ lục đã bị hủy nên không thể ghi nhận quyết định',
      );
    }
    if (existing.status !== 'draft' && existing.status !== 'sent') {
      throw new DomainError(
        'CHANGE_ORDER_ALREADY_DECIDED',
        409,
        'Phụ lục này đã có quyết định trước đó',
      );
    }

    const approvedVia = input.approvedVia ?? (input.esignEnvelopeId ? 'esign' : 'internal');
    let esignEnvelopeId: string | null = null;
    if (approvedVia === 'esign') {
      if (!input.esignEnvelopeId) {
        throw new DomainError(
          'VALIDATION',
          422,
          'Cần chọn hồ sơ eSign khi ghi nhận quyết định qua eSign',
        );
      }
      if (project.visibility === 'private') {
        throw new DomainError(
          'CHANGE_ORDER_PRIVATE_PROJECT_ESIGN_FORBIDDEN',
          422,
          'Dự án riêng tư không gắn hồ sơ eSign cho phụ lục thay đổi phạm vi',
        );
      }
      if (!(await isSignModuleActive(ctx))) {
        throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Ludy eSign chưa được bật cho công ty này', {
          module: 'sign',
        });
      }
      const lookup = await ctx.query<SignEnvelopeLookupResult>('sign.envelope.get', {
        envelopeId: input.esignEnvelopeId,
      });
      if (lookup.status !== 'ok') {
        throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Ludy eSign chưa được bật cho công ty này', {
          module: 'sign',
        });
      }
      if (input.decision === 'approved' && lookup.value.envelope.status !== 'completed') {
        throw new DomainError(
          'CHANGE_ORDER_ESIGN_ENVELOPE_INVALID',
          422,
          'Chỉ có thể ghi nhận duyệt qua eSign khi hồ sơ eSign đã hoàn tất ký',
        );
      }
      esignEnvelopeId = lookup.value.envelope.id;
    } else if (input.esignEnvelopeId) {
      throw new DomainError(
        'VALIDATION',
        422,
        'Không thể gắn hồ sơ eSign khi phương thức xác nhận là nội bộ',
      );
    }

    const decidedByName =
      input.decidedByName !== undefined && input.decidedByName !== null && input.decidedByName.trim() !== ''
        ? input.decidedByName.trim()
        : await resolveCallerDisplayName(ctx.trx, userId);
    const decisionNote = descriptionOf(input.decisionNote);
    // A draft that was never sent to a client portal must not leak internal decision notes onto a pre-attached portal link.
    const nextPortalLinkId = existing.status === 'draft' ? null : existing.portal_link_id;

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_change_order')
      .set({
        status: input.decision,
        portal_link_id: nextPortalLinkId,
        approved_via: approvedVia,
        esign_envelope_id: esignEnvelopeId,
        decision_note: decisionNote,
        decided_by_name: decidedByName,
        decided_by_user_id: userId,
        decided_by_email_hash: null,
        decided_at: ctx.now,
        tainted: true,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(CHANGE_ORDER_SELECT_COLUMNS)
      .executeTakeFirstOrThrow()) as ChangeOrderRow;

    ctx.audit({
      projectId: project.id,
      changeOrderId: updated.id,
      code: updated.code,
      status: updated.status,
      approvedVia: updated.approved_via,
      esignEnvelopeId: updated.esign_envelope_id,
      decidedByName: auditValue(CHANGE_ORDER_COLS, 'decided_by_name', updated.decided_by_name),
      decisionNote: auditValue(CHANGE_ORDER_COLS, 'decision_note', updated.decision_note),
    });

    return { changeOrder: toChangeOrderItem(updated, project.budget_currency, true) };
  },
});

export const projectChangeOrderApply = defineCommand({
  name: 'projects.change_order.apply',
  input: zProjectChangeOrderApplyInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_change_order', [
      'status',
      'applied_milestone_id',
      'applied_by',
      'applied_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project', [
      'budget_amount',
      'budget_hours',
      'target_on',
      'cost_alert_tier',
      'margin_negative_alerted',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_milestone', [
      'org_id',
      'id',
      'project_id',
      'name',
      'description',
      'target_on',
      'status',
      'sort_key',
      'created_by',
      'created_at',
      'updated_at',
      'billable_amount',
      'billing_currency',
      'billing_status',
      'billing_due_on',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectChangeOrderApplyResult> => {
    const userId = userOf(ctx.actor);
    // Strict lock order: project FIRST, then project_change_order, then project_milestone.
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await loadChangeOrder(ctx.trx, ctx.orgId, project.id, input.changeOrderId, true);
    if (existing.status === 'applied') {
      throw new DomainError(
        'CHANGE_ORDER_ALREADY_APPLIED',
        409,
        'Phụ lục này đã được áp dụng vào dự án trước đó',
      );
    }
    if (existing.status !== 'approved') {
      throw new DomainError(
        'CHANGE_ORDER_NOT_APPROVED',
        409,
        'Chỉ có thể áp dụng phụ lục sau khi đã được duyệt',
      );
    }

    const deltaAmount = money(existing.amount_delta);
    let nextBudgetAmount = project.budget_amount;
    if (!deltaAmount.isZero()) {
      const baseAmount = project.budget_amount !== null ? money(project.budget_amount) : money('0');
      const computedBudget = baseAmount.plus(deltaAmount);
      if (computedBudget.isNegative()) {
        throw new DomainError(
          'CHANGE_ORDER_NEGATIVE_BUDGET',
          422,
          'Áp dụng phụ lục sẽ làm ngân sách dự án nhỏ hơn 0',
        );
      }
      if (computedBudget.greaterThan(PROJECT_BUDGET_AMOUNT_MAX)) {
        throw new DomainError(
          'CHANGE_ORDER_INVALID_AMOUNT',
          422,
          'Ngân sách dự án sau điều chỉnh vượt quá giới hạn cho phép',
        );
      }
      nextBudgetAmount = formatMoney2(computedBudget);
    }

    let nextBudgetHours = project.budget_hours;
    if (existing.hours_delta_minutes !== 0) {
      const baseHours = project.budget_hours !== null ? money(project.budget_hours) : money('0');
      const hoursDelta = new Decimal(existing.hours_delta_minutes).div(60);
      const computedHours = baseHours.plus(hoursDelta);
      if (computedHours.isNegative()) {
        throw new DomainError(
          'CHANGE_ORDER_NEGATIVE_HOURS',
          422,
          'Áp dụng phụ lục sẽ làm định mức giờ dự án nhỏ hơn 0',
        );
      }
      if (computedHours.greaterThan(PROJECT_BUDGET_HOURS_MAX)) {
        throw new DomainError(
          'VALIDATION',
          422,
          'Định mức giờ dự án sau điều chỉnh vượt quá giới hạn cho phép',
        );
      }
      nextBudgetHours = formatMoney2(computedHours);
    }

    let nextTargetOn = project.target_on;
    if (input.targetOn !== undefined) {
      nextTargetOn = input.targetOn;
    } else if (
      input.applyScheduleDelta !== false &&
      existing.schedule_delta_days !== 0 &&
      project.target_on !== null
    ) {
      nextTargetOn = shiftLocalDate(project.target_on, existing.schedule_delta_days);
    }
    if (nextTargetOn !== null && project.start_on !== null && nextTargetOn < project.start_on) {
      throw new DomainError(
        'CHANGE_ORDER_INVALID_SCHEDULE',
        422,
        'Ngày mục tiêu sau điều chỉnh không được trước ngày bắt đầu dự án',
      );
    }

    let appliedMilestoneId: string | null = null;
    if (input.createMilestone === true) {
      if (!deltaAmount.greaterThan(0)) {
        throw new DomainError(
          'CHANGE_ORDER_MILESTONE_REQUIRES_POSITIVE_AMOUNT',
          422,
          'Chỉ có thể tạo cột mốc thanh toán khi phụ lục có giá trị tăng lớn hơn 0',
        );
      }

      const existingMilestones = await ctx.trx
        .selectFrom('ludy_projects.project_milestone')
        .select(['id', 'name', 'status', 'sort_key'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .orderBy('sort_key', 'asc')
        .orderBy('id', 'asc')
        .forUpdate()
        .execute();

      const activeMilestones = existingMilestones.filter((m) => m.status !== 'archived');
      if (activeMilestones.length >= PROJECT_MILESTONES_ACTIVE_MAX) {
        throw new DomainError(
          'PROJECT_MILESTONES_MAX',
          422,
          `Mỗi dự án tối đa ${PROJECT_MILESTONES_ACTIVE_MAX} cột mốc đang hoạt động`,
        );
      }

      const activeLowerNames = new Set(activeMilestones.map((m) => m.name.trim().toLowerCase()));
      let milestoneName: string;
      if (input.milestoneName !== undefined && input.milestoneName !== null && input.milestoneName.trim() !== '') {
        milestoneName = input.milestoneName.trim();
        if (activeLowerNames.has(milestoneName.toLowerCase())) {
          throw new DomainError(
            'PROJECT_MILESTONE_DUPLICATE',
            409,
            'Tên cột mốc này đã tồn tại trong dự án',
          );
        }
      } else {
        milestoneName = deduplicateDefaultMilestoneName(existing.code, existing.title, activeLowerNames);
      }

      const sortKey = await nextMilestoneSortKey(ctx, project.id, existingMilestones);
      const milestoneTargetOn = input.milestoneTargetOn !== undefined ? input.milestoneTargetOn : nextTargetOn;
      const milestoneBillingDueOn =
        input.milestoneBillingDueOn !== undefined ? input.milestoneBillingDueOn : milestoneTargetOn;
      const milestoneDescription =
        existing.description !== null
          ? existing.description.slice(0, PROJECT_MILESTONE_DESCRIPTION_MAX)
          : null;

      const insertedMilestone = await ctx.trx
        .insertInto('ludy_projects.project_milestone')
        .values({
          org_id: ctx.orgId,
          project_id: project.id,
          name: milestoneName,
          description: milestoneDescription,
          target_on: milestoneTargetOn,
          status: 'open',
          sort_key: sortKey,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
          billable_amount: deltaAmount.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4),
          billing_currency: project.budget_currency,
          billing_status: 'none',
          billing_due_on: milestoneBillingDueOn,
        })
        .returning(['id', 'name'])
        .executeTakeFirstOrThrow();

      appliedMilestoneId = insertedMilestone.id;
    }

    const projectChanged =
      nextBudgetAmount !== project.budget_amount ||
      nextBudgetHours !== project.budget_hours ||
      nextTargetOn !== project.target_on;

    if (projectChanged) {
      await ctx.trx
        .updateTable('ludy_projects.project')
        .set({
          budget_amount: nextBudgetAmount,
          budget_hours: nextBudgetHours,
          target_on: nextTargetOn,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', project.id)
        .execute();

      await syncProjectCostAlertStateOnly(ctx, {
        ...project,
        budget_amount: nextBudgetAmount,
        budget_hours: nextBudgetHours,
        target_on: nextTargetOn,
      });
    }

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_change_order')
      .set({
        status: 'applied',
        applied_milestone_id: appliedMilestoneId,
        applied_by: userId,
        applied_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(CHANGE_ORDER_SELECT_COLUMNS)
      .executeTakeFirstOrThrow()) as ChangeOrderRow;

    ctx.audit({
      projectId: project.id,
      changeOrderId: updated.id,
      code: updated.code,
      amountDelta: updated.amount_delta,
      hoursDeltaMinutes: updated.hours_delta_minutes,
      scheduleDeltaDays: updated.schedule_delta_days,
      previousBudgetAmount: project.budget_amount,
      nextBudgetAmount,
      previousBudgetHours: project.budget_hours,
      nextBudgetHours,
      previousTargetOn: project.target_on,
      nextTargetOn,
      appliedMilestoneId,
      ...(appliedMilestoneId !== null && input.milestoneName !== undefined
        ? { milestoneName: auditValue(MILESTONE_COLS, 'name', input.milestoneName) }
        : {}),
    });

    return {
      changeOrder: toChangeOrderItem(updated, project.budget_currency, true),
      projectBudgetAmount: formatBudgetDecimalOutput(nextBudgetAmount),
      projectBudgetHours: formatBudgetDecimalOutput(nextBudgetHours),
      projectTargetOn: nextTargetOn,
      appliedMilestoneId,
    };
  },
});

export const projectChangeOrderCancel = defineCommand({
  name: 'projects.change_order.cancel',
  input: zProjectChangeOrderCancelInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_change_order', [
      'status',
      'decision_note',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectChangeOrderMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await loadChangeOrder(ctx.trx, ctx.orgId, project.id, input.changeOrderId, true);
    if (existing.status === 'applied') {
      throw new DomainError(
        'CHANGE_ORDER_ALREADY_APPLIED',
        409,
        'Phụ lục đã áp dụng vào dự án nên không thể hủy',
      );
    }
    if (existing.status === 'cancelled') {
      throw new DomainError(
        'CHANGE_ORDER_ALREADY_CANCELLED',
        409,
        'Phụ lục này đã bị hủy trước đó',
      );
    }

    const nextNote = input.reason !== undefined ? descriptionOf(input.reason) : existing.decision_note;

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_change_order')
      .set({
        status: 'cancelled',
        decision_note: nextNote,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(CHANGE_ORDER_SELECT_COLUMNS)
      .executeTakeFirstOrThrow()) as ChangeOrderRow;

    ctx.audit({
      projectId: project.id,
      changeOrderId: updated.id,
      code: updated.code,
      previousStatus: existing.status,
      status: updated.status,
      ...(input.reason !== undefined
        ? { reason: auditValue(CHANGE_ORDER_COLS, 'decision_note', updated.decision_note) }
        : {}),
    });

    return { changeOrder: toChangeOrderItem(updated, project.budget_currency, true) };
  },
});

export const projectChangeOrderCommands = [
  projectChangeOrderCreate,
  projectChangeOrderUpdate,
  projectChangeOrderSendToPortal,
  projectChangeOrderRecordInternalDecision,
  projectChangeOrderApply,
  projectChangeOrderCancel,
] as const;

export const projectChangeOrderQueries = [
  projectChangeOrderList,
  projectChangeOrderGet,
] as const;
