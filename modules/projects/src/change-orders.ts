// SPDX-License-Identifier: AGPL-3.0-only
// Projects Scope Change Orders (#10401, Wave 33B Slice 1).
// One write path: every state transition runs through Runtime.execute() with consistent
// lock order (project -> project_change_order -> project_milestone), decimal.js arithmetic,
// non-manager money redaction, and explicit human-approved application into project budget,
// hours, target date, and optional Wave 28A billable milestone.
import { sql } from 'kysely';
import {
  PROJECT_BUDGET_LINES_ACTIVE_MAX,
  PROJECT_BUDGET_LINE_ALERT_THRESHOLD_DEFAULT,
  PROJECT_BUDGET_LINE_AMOUNT_MAX,
  PROJECT_BUDGET_LINE_CODE_MAX,
  PROJECT_BUDGET_LINE_NAME_MAX,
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
  zProjectChangeOrderEsignStatusInput,
  zProjectChangeOrderGetInput,
  zProjectChangeOrderLinkEsignInput,
  zProjectChangeOrderListInput,
  zProjectChangeOrderRecordInternalDecisionInput,
  zProjectChangeOrderSendToPortalInput,
  zProjectChangeOrderSyncEsignInput,
  zProjectChangeOrderUpdateInput,
  type ProjectBudgetCurrency,
  type ProjectBudgetLineCategoryContract,
  type ProjectChangeOrderApplyResult,
  type ProjectChangeOrderApprovedVia,
  type ProjectChangeOrderEsignStatusItem,
  type ProjectChangeOrderEsignStatusResult,
  type ProjectChangeOrderGetResult,
  type ProjectChangeOrderItem,
  type ProjectChangeOrderLinkEsignResult,
  type ProjectChangeOrderListResult,
  type ProjectChangeOrderMutateResult,
  type ProjectChangeOrderStatus,
  type ProjectChangeOrderSyncEsignResult,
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
  memberProfilesMap,
  syncProjectCostAlertStateOnly,
  userOf,
  type Trx,
} from './shared.ts';

const TABLES = projectsManifest.tables;
const CHANGE_ORDER_COLS = TABLES.ludy_projects.project_change_order;
const MILESTONE_COLS = TABLES.ludy_projects.project_milestone;
const AMOUNT_DELTA_MAX_ABS = new Decimal(PROJECT_CHANGE_ORDER_AMOUNT_DELTA_MAX_ABS);
const BUDGET_LINE_AMOUNT_MAX_DEC = new Decimal(PROJECT_BUDGET_LINE_AMOUNT_MAX);
const PROJECT_BUDGET_AMOUNT_MAX = new Decimal('9999999999999999.99');
const PROJECT_BUDGET_HOURS_MAX = new Decimal('99999999.99');
const SAFE_CERTIFICATE_CODE_RE = /^[A-Za-z0-9._-]{1,64}$/;
const TERMINAL_UNSUCCESSFUL_ENVELOPE_STATUSES = new Set(['declined', 'voided', 'expired']);

interface SignEnvelopeLookupSigner {
  signerRole?: string | null;
  status?: string | null;
  name?: string | null;
  userId?: string | null;
}

interface SignEnvelopeLookupResult {
  envelope: {
    id: string;
    status: string;
    sourceKind: string | null;
    sourceId: string | null;
    sealStatus: string | null;
    certificateCode: string | null;
    completedAt: string | null;
    declinedAt: string | null;
    voidedAt: string | null;
    expiredAt: string | null;
  };
  signers?: SignEnvelopeLookupSigner[];
}

function extractSafeCertificateCode(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() ?? '';
  return SAFE_CERTIFICATE_CODE_RE.test(trimmed) ? trimmed : null;
}

function toCertificateVerifyPath(cert: string | null): string | null {
  return cert ? `/-/sign/verify#code=${cert}` : null;
}

function countNonCcSigners(signers: readonly SignEnvelopeLookupSigner[] | undefined): {
  signedCount: number;
  totalSigners: number;
} {
  if (!signers || signers.length === 0) return { signedCount: 0, totalSigners: 0 };
  let totalSigners = 0;
  let signedCount = 0;
  for (const signer of signers) {
    if (signer.signerRole === 'cc') continue;
    totalSigners += 1;
    if (signer.status === 'signed') signedCount += 1;
  }
  return { signedCount, totalSigners };
}

async function resolveEsignDecidedByName(
  signers: readonly SignEnvelopeLookupSigner[] | undefined,
  expectedSignerStatus: 'signed' | 'declined',
  trx: Trx,
  userId: string,
): Promise<string> {
  const list = signers ?? [];
  // Prefer the first external (client) signer who acted, then any non-cc signer, then caller display name; never fall back to email.
  const externalActor = list.find(
    (s) =>
      s.signerRole !== 'cc' &&
      s.status === expectedSignerStatus &&
      (s.userId === null || s.userId === undefined) &&
      typeof s.name === 'string' &&
      s.name.trim() !== '',
  );
  if (externalActor?.name) {
    return externalActor.name.trim().slice(0, PROJECT_CHANGE_ORDER_DECIDED_BY_NAME_MAX);
  }
  const anyActor = list.find(
    (s) =>
      s.signerRole !== 'cc' &&
      s.status === expectedSignerStatus &&
      typeof s.name === 'string' &&
      s.name.trim() !== '',
  );
  if (anyActor?.name) {
    return anyActor.name.trim().slice(0, PROJECT_CHANGE_ORDER_DECIDED_BY_NAME_MAX);
  }
  return resolveCallerDisplayName(trx, userId);
}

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
  const profiles = await memberProfilesMap(trx, [userId]);
  // Never fall back to staff email: decided_by_name is projected onto unauthenticated Client Portals.
  const raw = profiles.get(userId)?.displayName?.trim() || 'Member';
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

    const mutatesCommercialTerms =
      input.title !== undefined ||
      input.description !== undefined ||
      input.amountDelta !== undefined ||
      input.hoursDeltaMinutes !== undefined ||
      input.scheduleDeltaDays !== undefined;
    if (mutatesCommercialTerms && existing.esign_envelope_id !== null) {
      let linkedStillActive = true;
      if (await isSignModuleActive(ctx)) {
        try {
          const priorLookup = await ctx.query<SignEnvelopeLookupResult>('sign.envelope.get', {
            envelopeId: existing.esign_envelope_id,
          });
          linkedStillActive =
            priorLookup.status !== 'ok' ||
            !TERMINAL_UNSUCCESSFUL_ENVELOPE_STATUSES.has(priorLookup.value.envelope.status);
        } catch (err) {
          if (err instanceof DomainError && err.code === 'SIGN_ENVELOPE_NOT_FOUND') {
            linkedStillActive = false;
          } else {
            throw err;
          }
        }
      }
      if (linkedStillActive) {
        throw new DomainError(
          'CHANGE_ORDER_ESIGN_LOCKED',
          409,
          'Không thể chỉnh sửa nội dung hoặc giá trị phụ lục khi đang gắn hồ sơ eSign hoạt động',
        );
      }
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
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const preview = await loadChangeOrder(ctx.trx, ctx.orgId, project.id, input.changeOrderId, false);
    const assertDecidable = (row: ChangeOrderRow): void => {
      if (row.status === 'applied') {
        throw new DomainError(
          'CHANGE_ORDER_ALREADY_APPLIED',
          409,
          'Phụ lục đã được áp dụng vào dự án nên không thể ghi nhận quyết định lại',
        );
      }
      if (row.status === 'cancelled') {
        throw new DomainError(
          'CHANGE_ORDER_ALREADY_CANCELLED',
          409,
          'Phụ lục đã bị hủy nên không thể ghi nhận quyết định',
        );
      }
      if (row.status !== 'draft' && row.status !== 'sent') {
        throw new DomainError(
          'CHANGE_ORDER_ALREADY_DECIDED',
          409,
          'Phụ lục này đã có quyết định trước đó',
        );
      }
    };
    assertDecidable(preview);

    const approvedVia = input.approvedVia ?? (input.esignEnvelopeId ? 'esign' : 'internal');
    let esignEnvelopeId: string | null = preview.esign_envelope_id;
    let existing: ChangeOrderRow;

    if (approvedVia === 'esign') {
      const targetEnvelopeId = input.esignEnvelopeId ?? preview.esign_envelope_id;
      if (!targetEnvelopeId) {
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
        envelopeId: targetEnvelopeId,
      });
      if (lookup.status !== 'ok') {
        throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Ludy eSign chưa được bật cho công ty này', {
          module: 'sign',
        });
      }
      const { envelope } = lookup.value;
      const validSource =
        envelope.sourceKind === 'standalone' ||
        (envelope.sourceKind === 'project_acceptance' && envelope.sourceId === project.id);
      if (!validSource) {
        throw new DomainError(
          'CHANGE_ORDER_ESIGN_ENVELOPE_MISMATCH',
          422,
          'Hồ sơ eSign không thuộc dự án này hoặc không phải hồ sơ phụ lục hợp lệ',
        );
      }
      if (input.decision === 'approved' && envelope.status !== 'completed') {
        throw new DomainError(
          'CHANGE_ORDER_ESIGN_ENVELOPE_INVALID',
          422,
          'Chỉ có thể ghi nhận duyệt qua eSign khi hồ sơ eSign đã hoàn tất ký',
        );
      }
      if (
        input.decision === 'declined' &&
        TERMINAL_UNSUCCESSFUL_ENVELOPE_STATUSES.has(envelope.status) &&
        envelope.status !== 'declined'
      ) {
        throw new DomainError(
          'CHANGE_ORDER_ESIGN_ENVELOPE_INVALID',
          422,
          'Hồ sơ eSign đã bị hủy hoặc hết hạn nên không thể dùng để ghi nhận quyết định từ chối',
        );
      }

      // Canonical lock order matching link_esign & milestone.link_acceptance_envelope.
      const sharedEnvLockKey = `projects.esign.envelope:${ctx.orgId}:${envelope.id}`;
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${sharedEnvLockKey}, 0))`.execute(
        ctx.trx,
      );
      const envLockKey = `projects.change_order.envelope:${ctx.orgId}:${envelope.id}`;
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${envLockKey}, 0))`.execute(
        ctx.trx,
      );

      existing = await loadChangeOrder(ctx.trx, ctx.orgId, project.id, input.changeOrderId, true);
      assertDecidable(existing);

      if (existing.esign_envelope_id !== null && existing.esign_envelope_id !== envelope.id) {
        let priorStillActive = true;
        try {
          const priorLookup = await ctx.query<SignEnvelopeLookupResult>('sign.envelope.get', {
            envelopeId: existing.esign_envelope_id,
          });
          priorStillActive =
            priorLookup.status !== 'ok' ||
            !TERMINAL_UNSUCCESSFUL_ENVELOPE_STATUSES.has(priorLookup.value.envelope.status);
        } catch (err) {
          if (
            err instanceof DomainError &&
            (err.code === 'SIGN_ENVELOPE_NOT_FOUND' || err.code === 'FORBIDDEN' || err.code === 'SIGN_FORBIDDEN')
          ) {
            priorStillActive = false;
          } else {
            throw err;
          }
        }
        if (priorStillActive) {
          throw new DomainError(
            'CHANGE_ORDER_ESIGN_ALREADY_LINKED',
            409,
            'Phụ lục đã gắn một hồ sơ eSign đang hoạt động; không thể thay bằng hồ sơ khác',
          );
        }
      }

      // Three-way duplicate check across change orders, handover packs, and milestones in this org.
      const duplicateCo = await ctx.trx
        .selectFrom('ludy_projects.project_change_order')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('esign_envelope_id', '=', envelope.id)
        .where('id', '<>', existing.id)
        .limit(1)
        .executeTakeFirst();
      if (duplicateCo) {
        throw new DomainError(
          'CHANGE_ORDER_ESIGN_ENVELOPE_IN_USE',
          409,
          'Hồ sơ eSign này đã được gắn với một phụ lục khác',
        );
      }
      const duplicateHandover = await ctx.trx
        .selectFrom('ludy_projects.project_handover_pack')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where(sql<boolean>`snapshot_json -> 'esign' ->> 'envelopeId' = ${envelope.id}`)
        .limit(1)
        .executeTakeFirst();
      if (duplicateHandover) {
        throw new DomainError(
          'CHANGE_ORDER_ESIGN_ENVELOPE_IN_USE',
          409,
          'Hồ sơ eSign này đã được gắn với một hồ sơ bàn giao',
        );
      }
      const duplicateMilestone = await ctx.trx
        .selectFrom('ludy_projects.project_milestone')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('acceptance_envelope_id', '=', envelope.id)
        .limit(1)
        .executeTakeFirst();
      if (duplicateMilestone) {
        throw new DomainError(
          'CHANGE_ORDER_ESIGN_ENVELOPE_IN_USE',
          409,
          'Hồ sơ eSign này đã được gắn với một cột mốc nghiệm thu',
        );
      }

      esignEnvelopeId = envelope.id;
    } else {
      if (input.esignEnvelopeId) {
        throw new DomainError(
          'VALIDATION',
          422,
          'Không thể gắn hồ sơ eSign khi phương thức xác nhận là nội bộ',
        );
      }
      existing = await loadChangeOrder(ctx.trx, ctx.orgId, project.id, input.changeOrderId, true);
      assertDecidable(existing);

      if (existing.esign_envelope_id !== null) {
        let linkedStillActive = true;
        if (await isSignModuleActive(ctx)) {
          try {
            const priorLookup = await ctx.query<SignEnvelopeLookupResult>('sign.envelope.get', {
              envelopeId: existing.esign_envelope_id,
            });
            linkedStillActive =
              priorLookup.status !== 'ok' ||
              !TERMINAL_UNSUCCESSFUL_ENVELOPE_STATUSES.has(priorLookup.value.envelope.status);
          } catch (err) {
            if (err instanceof DomainError && err.code === 'SIGN_ENVELOPE_NOT_FOUND') {
              linkedStillActive = false;
            } else {
              throw err;
            }
          }
        }
        if (linkedStillActive) {
          throw new DomainError(
            'CHANGE_ORDER_ESIGN_LOCKED',
            409,
            'Phụ lục đang gắn hồ sơ eSign hoạt động; hãy đồng bộ kết quả eSign hoặc hủy hồ sơ eSign trước khi ghi nhận quyết định nội bộ',
          );
        }
      }
      // Preserve any historical linked envelope ID rather than silently wiping it to null.
      esignEnvelopeId = existing.esign_envelope_id;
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
    tableWrite(TABLES, 'ludy_projects', 'project_budget_line', [
      'org_id',
      'id',
      'project_id',
      'code',
      'name',
      'category',
      'unit',
      'planned_quantity',
      'planned_unit_rate',
      'planned_amount',
      'revised_amount',
      'currency',
      'milestone_id',
      'change_order_id',
      'source_kind',
      'alert_threshold_pct',
      'status',
      'sort_order',
      'note',
      'created_by',
      'created_at',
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
    // Strict canonical lock order: project -> project_change_order -> project_budget_line -> project_milestone.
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

    // Lock and validate optional project_budget_line BEFORE project_milestone to preserve canonical lock order:
    // project -> project_change_order -> project_budget_line -> project_milestone.
    let preparedBudgetLineUpdate: {
      id: string;
      nextRevisedAmount: string;
    } | null = null;
    let preparedBudgetLineCreate: {
      code: string;
      name: string;
      category: ProjectBudgetLineCategoryContract;
      unit: string | null;
      amount: string;
      alertThresholdPct: number;
      sortOrder: number;
      note: string | null;
    } | null = null;

    if (input.budgetLineAction !== undefined) {
      if (input.budgetLineAction.mode === 'adjust_existing') {
        const targetLine = await ctx.trx
          .selectFrom('ludy_projects.project_budget_line')
          .select(['id', 'currency', 'revised_amount', 'status'])
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('id', '=', input.budgetLineAction.budgetLineId)
          .forUpdate()
          .executeTakeFirst();
        if (!targetLine) {
          throw new DomainError(
            'PROJECT_BUDGET_LINE_NOT_FOUND',
            404,
            'Không tìm thấy hạng mục dự toán này trong dự án',
          );
        }
        if (targetLine.currency !== project.budget_currency) {
          throw new DomainError(
            'PROJECT_EXPENSE_CURRENCY_MISMATCH',
            409,
            'Đơn vị tiền tệ của hạng mục dự toán không khớp với tiền tệ dự án',
          );
        }
        if (targetLine.status === 'archived') {
          throw new DomainError(
            'PROJECT_BUDGET_LINE_ARCHIVED',
            409,
            'Không thể điều chỉnh hạng mục dự toán đã lưu trữ',
          );
        }
        if (targetLine.status === 'locked') {
          throw new DomainError(
            'PROJECT_BUDGET_LINE_LOCKED',
            409,
            'Hạng mục dự toán đã khóa; cần mở khóa trước khi điều chỉnh từ phụ lục',
          );
        }
        const computedRevised = money(targetLine.revised_amount).plus(deltaAmount);
        if (computedRevised.isNegative()) {
          throw new DomainError(
            'BUDGET_LINE_NEGATIVE_REVISED_AMOUNT',
            422,
            'Áp dụng phụ lục sẽ làm dự toán điều chỉnh của hạng mục nhỏ hơn 0',
          );
        }
        if (computedRevised.greaterThan(BUDGET_LINE_AMOUNT_MAX_DEC)) {
          throw new DomainError(
            'CHANGE_ORDER_INVALID_AMOUNT',
            422,
            'Dự toán điều chỉnh của hạng mục vượt quá giới hạn cho phép',
          );
        }
        preparedBudgetLineUpdate = {
          id: targetLine.id,
          nextRevisedAmount: computedRevised.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4),
        };
      } else {
        if (deltaAmount.isNegative()) {
          throw new DomainError(
            'BUDGET_LINE_NEGATIVE_REVISED_AMOUNT',
            422,
            'Không thể tạo hạng mục dự toán mới từ phụ lục có giá trị âm',
          );
        }
        if (deltaAmount.greaterThan(BUDGET_LINE_AMOUNT_MAX_DEC)) {
          throw new DomainError(
            'CHANGE_ORDER_INVALID_AMOUNT',
            422,
            'Giá trị hạng mục dự toán vượt quá giới hạn cho phép',
          );
        }
        const existingBudgetLines = await ctx.trx
          .selectFrom('ludy_projects.project_budget_line')
          .select(['id', 'code', 'sort_order'])
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('status', '!=', 'archived')
          .orderBy('id', 'asc')
          .forUpdate()
          .execute();
        if (existingBudgetLines.length >= PROJECT_BUDGET_LINES_ACTIVE_MAX) {
          throw new DomainError(
            'PROJECT_BUDGET_LINES_MAX',
            422,
            `Mỗi dự án chỉ hỗ trợ tối đa ${PROJECT_BUDGET_LINES_ACTIVE_MAX} hạng mục dự toán đang hoạt động`,
          );
        }
        const activeLowerCodes = new Set(existingBudgetLines.map((l) => l.code.trim().toLowerCase()));
        let code: string;
        if (input.budgetLineAction.code !== undefined) {
          code = input.budgetLineAction.code.trim();
          if (activeLowerCodes.has(code.toLowerCase())) {
            throw new DomainError(
              'PROJECT_BUDGET_LINE_CODE_DUPLICATE',
              409,
              'Mã hạng mục dự toán này đã tồn tại trong dự án',
            );
          }
        } else {
          const baseCode = existing.code.trim().slice(0, PROJECT_BUDGET_LINE_CODE_MAX);
          code = baseCode;
          if (activeLowerCodes.has(code.toLowerCase())) {
            let resolved: string | null = null;
            for (let n = 2; n <= PROJECT_BUDGET_LINES_ACTIVE_MAX + 2; n += 1) {
              const suffix = `-${n}`;
              const candidate = `${baseCode.slice(0, Math.max(1, PROJECT_BUDGET_LINE_CODE_MAX - suffix.length))}${suffix}`;
              if (!activeLowerCodes.has(candidate.toLowerCase())) {
                resolved = candidate;
                break;
              }
            }
            if (resolved === null) {
              throw new DomainError(
                'PROJECT_BUDGET_LINE_CODE_DUPLICATE',
                409,
                'Không thể tạo mã hạng mục dự toán duy nhất cho phụ lục này',
              );
            }
            code = resolved;
          }
        }
        const defaultName = `${existing.code}: ${existing.title}`
          .trim()
          .slice(0, PROJECT_BUDGET_LINE_NAME_MAX)
          .trim();
        const name = input.budgetLineAction.name?.trim() || defaultName || existing.code;
        const unitRaw = input.budgetLineAction.unit;
        const unit =
          unitRaw !== undefined && unitRaw !== null && unitRaw.trim() !== ''
            ? unitRaw.trim()
            : null;
        const noteRaw = input.budgetLineAction.note;
        const note =
          noteRaw !== undefined && noteRaw !== null && noteRaw.trim() !== ''
            ? noteRaw.trim()
            : null;
        let maxSortOrder = -1;
        for (const l of existingBudgetLines) {
          if (l.sort_order > maxSortOrder) maxSortOrder = l.sort_order;
        }
        preparedBudgetLineCreate = {
          code,
          name,
          category: input.budgetLineAction.category,
          unit,
          amount: deltaAmount.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4),
          alertThresholdPct:
            input.budgetLineAction.alertThresholdPct ?? PROJECT_BUDGET_LINE_ALERT_THRESHOLD_DEFAULT,
          sortOrder: maxSortOrder + 1,
          note,
        };
      }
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

    let appliedBudgetLineId: string | null = null;
    if (preparedBudgetLineUpdate !== null) {
      await ctx.trx
        .updateTable('ludy_projects.project_budget_line')
        .set({
          revised_amount: preparedBudgetLineUpdate.nextRevisedAmount,
          change_order_id: existing.id,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', preparedBudgetLineUpdate.id)
        .execute();
      appliedBudgetLineId = preparedBudgetLineUpdate.id;
    } else if (preparedBudgetLineCreate !== null) {
      const insertedLine = await ctx.trx
        .insertInto('ludy_projects.project_budget_line')
        .values({
          org_id: ctx.orgId,
          project_id: project.id,
          code: preparedBudgetLineCreate.code,
          name: preparedBudgetLineCreate.name,
          category: preparedBudgetLineCreate.category,
          unit: preparedBudgetLineCreate.unit,
          planned_quantity: null,
          planned_unit_rate: null,
          planned_amount: preparedBudgetLineCreate.amount,
          revised_amount: preparedBudgetLineCreate.amount,
          currency: project.budget_currency,
          milestone_id: appliedMilestoneId,
          change_order_id: existing.id,
          source_kind: 'change_order',
          alert_threshold_pct: preparedBudgetLineCreate.alertThresholdPct,
          status: 'active',
          sort_order: preparedBudgetLineCreate.sortOrder,
          note: preparedBudgetLineCreate.note,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      appliedBudgetLineId = insertedLine.id;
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
      appliedBudgetLineId,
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
      appliedBudgetLineId,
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

export const projectChangeOrderLinkEsign = defineCommand({
  name: 'projects.change_order.link_esign',
  input: zProjectChangeOrderLinkEsignInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_change_order', [
      'esign_envelope_id',
      'status',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectChangeOrderLinkEsignResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    if (project.visibility === 'private') {
      throw new DomainError(
        'CHANGE_ORDER_PRIVATE_PROJECT_ESIGN_FORBIDDEN',
        422,
        'Dự án riêng tư không gắn hồ sơ eSign chia sẻ cho phụ lục phát sinh',
      );
    }

    if (!(await isSignModuleActive(ctx))) {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Ludy eSign chưa được bật cho công ty này', {
        module: 'sign',
      });
    }

    const envelopeLookup = await ctx.query<SignEnvelopeLookupResult>('sign.envelope.get', {
      envelopeId: input.envelopeId,
    });
    if (envelopeLookup.status !== 'ok') {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Ludy eSign chưa được bật cho công ty này', {
        module: 'sign',
      });
    }
    const { envelope } = envelopeLookup.value;
    if (envelope.sourceKind !== 'project_acceptance' || envelope.sourceId !== project.id) {
      throw new DomainError(
        'CHANGE_ORDER_ESIGN_ENVELOPE_MISMATCH',
        422,
        'Hồ sơ eSign không thuộc dự án này hoặc không có loại nguồn nghiệm thu dự án',
      );
    }
    if (TERMINAL_UNSUCCESSFUL_ENVELOPE_STATUSES.has(envelope.status)) {
      throw new DomainError(
        'CHANGE_ORDER_ESIGN_ENVELOPE_MISMATCH',
        422,
        'Không thể gắn hồ sơ eSign đã bị từ chối, hủy hoặc hết hạn vào phụ lục',
      );
    }

    // Deterministic lock order: shared org-envelope lock first, then CO-envelope lock, then CO row.
    const sharedEnvLockKey = `projects.esign.envelope:${ctx.orgId}:${envelope.id}`;
    const coEnvLockKey = `projects.change_order.envelope:${ctx.orgId}:${envelope.id}`;
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${sharedEnvLockKey}, 0))`.execute(
      ctx.trx,
    );
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${coEnvLockKey}, 0))`.execute(
      ctx.trx,
    );

    const existing = await loadChangeOrder(ctx.trx, ctx.orgId, project.id, input.changeOrderId, true);
    if (existing.status !== 'draft' && existing.status !== 'sent') {
      throw new DomainError(
        'CHANGE_ORDER_ESIGN_LOCKED',
        409,
        'Chỉ có thể gắn hồ sơ eSign khi phụ lục đang ở trạng thái nháp hoặc đã gửi',
      );
    }

    // Idempotent re-link of the same envelope (still allowing optional draft -> sent transition).
    if (existing.esign_envelope_id === envelope.id) {
      if (input.markSent === true && existing.status === 'draft') {
        const marked = (await ctx.trx
          .updateTable('ludy_projects.project_change_order')
          .set({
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
          changeOrderId: marked.id,
          code: marked.code,
          esignEnvelopeId: envelope.id,
          envelopeStatus: envelope.status,
          markedSent: true,
        });

        return {
          changeOrder: toChangeOrderItem(marked, project.budget_currency, true),
          envelopeId: envelope.id,
          envelopeStatus: envelope.status,
        };
      }
      return {
        changeOrder: toChangeOrderItem(existing, project.budget_currency, true),
        envelopeId: envelope.id,
        envelopeStatus: envelope.status,
      };
    }

    if (existing.esign_envelope_id !== null) {
      let priorStillActive = false;
      try {
        const priorLookup = await ctx.query<SignEnvelopeLookupResult>('sign.envelope.get', {
          envelopeId: existing.esign_envelope_id,
        });
        priorStillActive =
          priorLookup.status === 'ok' &&
          !TERMINAL_UNSUCCESSFUL_ENVELOPE_STATUSES.has(priorLookup.value.envelope.status);
      } catch (err) {
        if (
          err instanceof DomainError &&
          (err.code === 'SIGN_ENVELOPE_NOT_FOUND' || err.code === 'FORBIDDEN' || err.code === 'SIGN_FORBIDDEN')
        ) {
          // Prior envelope was deleted or is no longer accessible: allow replacement.
          priorStillActive = false;
        } else {
          throw err;
        }
      }
      if (priorStillActive) {
        throw new DomainError(
          'CHANGE_ORDER_ESIGN_ALREADY_LINKED',
          409,
          'Phụ lục đã gắn một hồ sơ eSign đang hoạt động; chỉ được thay thế khi hồ sơ cũ bị từ chối, hủy hoặc hết hạn',
        );
      }
    }

    const [otherChangeOrder, otherHandoverPack, otherMilestone] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_projects.project_change_order')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('esign_envelope_id', '=', envelope.id)
        .where('id', '<>', existing.id)
        .limit(1)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_projects.project_handover_pack')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where(sql<boolean>`snapshot_json -> 'esign' ->> 'envelopeId' = ${envelope.id}`)
        .limit(1)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_projects.project_milestone')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('acceptance_envelope_id', '=', envelope.id)
        .limit(1)
        .executeTakeFirst(),
    ]);
    if (otherChangeOrder || otherHandoverPack || otherMilestone) {
      throw new DomainError(
        'CHANGE_ORDER_ESIGN_ENVELOPE_IN_USE',
        409,
        'Hồ sơ eSign này đã được gắn với một phụ lục, gói bàn giao hoặc cột mốc khác trong dự án',
      );
    }

    const nextStatus: ProjectChangeOrderStatus =
      input.markSent === true && existing.status === 'draft' ? 'sent' : existing.status;

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_change_order')
      .set({
        esign_envelope_id: envelope.id,
        status: nextStatus,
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
      previousEnvelopeId: existing.esign_envelope_id,
      esignEnvelopeId: envelope.id,
      envelopeStatus: envelope.status,
      previousStatus: existing.status,
      status: updated.status,
    });

    return {
      changeOrder: toChangeOrderItem(updated, project.budget_currency, true),
      envelopeId: envelope.id,
      envelopeStatus: envelope.status,
    };
  },
});

export const projectChangeOrderSyncEsign = defineCommand({
  name: 'projects.change_order.sync_esign',
  input: zProjectChangeOrderSyncEsignInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // Structural enforcement: sync_esign NEVER touches ludy_projects.project or project_milestone.
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_change_order', [
      'status',
      'portal_link_id',
      'approved_via',
      'decided_by_name',
      'decided_by_user_id',
      'decided_by_email_hash',
      'decided_at',
      'tainted',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectChangeOrderSyncEsignResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    if (project.visibility === 'private') {
      throw new DomainError(
        'CHANGE_ORDER_PRIVATE_PROJECT_ESIGN_FORBIDDEN',
        422,
        'Dự án riêng tư không đồng bộ trạng thái eSign cho phụ lục phát sinh',
      );
    }

    if (!(await isSignModuleActive(ctx))) {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Ludy eSign chưa được bật cho công ty này', {
        module: 'sign',
      });
    }

    const existing = await loadChangeOrder(ctx.trx, ctx.orgId, project.id, input.changeOrderId, true);
    if (existing.esign_envelope_id === null) {
      throw new DomainError(
        'CHANGE_ORDER_ESIGN_NOT_LINKED',
        422,
        'Phụ lục này chưa được gắn hồ sơ eSign',
      );
    }

    const envelopeLookup = await ctx.query<SignEnvelopeLookupResult>('sign.envelope.get', {
      envelopeId: existing.esign_envelope_id,
    });
    if (envelopeLookup.status !== 'ok') {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Ludy eSign chưa được bật cho công ty này', {
        module: 'sign',
      });
    }
    const { envelope, signers } = envelopeLookup.value;
    if (envelope.sourceKind !== 'project_acceptance' || envelope.sourceId !== project.id) {
      throw new DomainError(
        'CHANGE_ORDER_ESIGN_ENVELOPE_MISMATCH',
        422,
        'Hồ sơ eSign gắn với phụ lục không còn khớp với dự án này',
      );
    }

    const safeCert = extractSafeCertificateCode(envelope.certificateCode);
    const certificateVerifyPath = toCertificateVerifyPath(safeCert);

    // Intentionally accept envelope.status === 'completed' even if async PDF sealing is still pending
    // (matches milestone-billing-bridge.ts; certificateCode is validated and returned when present).
    const canTransition = existing.status === 'draft' || existing.status === 'sent';
    if (!canTransition || (envelope.status !== 'completed' && envelope.status !== 'declined')) {
      return {
        synced: false,
        changeOrder: toChangeOrderItem(existing, project.budget_currency, true),
        envelopeId: envelope.id,
        envelopeStatus: envelope.status,
        sealStatus: envelope.sealStatus ?? null,
        certificateCode: safeCert,
        certificateVerifyPath,
      };
    }

    const targetStatus: ProjectChangeOrderStatus =
      envelope.status === 'completed' ? 'approved' : 'declined';
    const expectedSignerStatus = envelope.status === 'completed' ? 'signed' : 'declined';
    const decidedByName = await resolveEsignDecidedByName(signers, expectedSignerStatus, ctx.trx, userId);
    const decidedAtRaw = envelope.status === 'completed' ? envelope.completedAt : envelope.declinedAt;
    const decidedAt = decidedAtRaw ? new Date(decidedAtRaw) : ctx.now;
    // Matches record_internal_decision: a draft CO that was never sent to the client portal must not
    // become visible on a pre-attached portal link upon transitioning out of draft (portal SQL shows status <> 'draft').
    const nextPortalLinkId = existing.status === 'draft' ? null : existing.portal_link_id;

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_change_order')
      .set({
        status: targetStatus,
        portal_link_id: nextPortalLinkId,
        approved_via: 'esign',
        decided_by_name: decidedByName,
        decided_by_user_id: null,
        decided_by_email_hash: null,
        decided_at: decidedAt,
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
      previousStatus: existing.status,
      status: updated.status,
      approvedVia: updated.approved_via,
      esignEnvelopeId: envelope.id,
      envelopeStatus: envelope.status,
      hasCertificateCode: safeCert !== null,
      decidedByName: auditValue(CHANGE_ORDER_COLS, 'decided_by_name', updated.decided_by_name),
    });

    return {
      synced: true,
      changeOrder: toChangeOrderItem(updated, project.budget_currency, true),
      envelopeId: envelope.id,
      envelopeStatus: envelope.status,
      sealStatus: envelope.sealStatus ?? null,
      certificateCode: safeCert,
      certificateVerifyPath,
    };
  },
});

export const projectChangeOrderEsignStatus = defineQuery({
  name: 'projects.change_order.esign_status',
  input: zProjectChangeOrderEsignStatusInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectChangeOrderEsignStatusResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    if (project.visibility === 'private' || !(await isSignModuleActive(ctx))) {
      return {
        projectId: project.id,
        signActive: false,
        items: [],
      };
    }

    const isManager = canManageProject(ctx.role, userId, project.owner_user_id);
    const isArchived = project.status === 'archived';

    let q = ctx.trx
      .selectFrom('ludy_projects.project_change_order')
      .select(['id', 'code', 'status', 'esign_envelope_id'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('esign_envelope_id', 'is not', null)
      .orderBy('seq_no', 'asc')
      .orderBy('id', 'asc')
      .limit(PROJECT_CHANGE_ORDERS_MAX);
    if (input.changeOrderIds && input.changeOrderIds.length > 0) {
      q = q.where('id', 'in', [...new Set(input.changeOrderIds)]);
    }
    const linkedRows = await q.execute();
    if (linkedRows.length === 0) {
      return {
        projectId: project.id,
        signActive: true,
        items: [],
      };
    }

    const uniqueEnvelopeIds = [
      ...new Set(
        linkedRows
          .map((row) => row.esign_envelope_id)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      ),
    ];

    const envelopeMap = new Map<string, SignEnvelopeLookupResult>();
    for (const envelopeId of uniqueEnvelopeIds) {
      try {
        const lookup = await ctx.query<SignEnvelopeLookupResult>('sign.envelope.get', { envelopeId });
        if (
          lookup.status === 'ok' &&
          (lookup.value.envelope.sourceKind === 'standalone' ||
            (lookup.value.envelope.sourceKind === 'project_acceptance' &&
              lookup.value.envelope.sourceId === project.id))
        ) {
          envelopeMap.set(envelopeId, lookup.value);
        }
      } catch {
        // Degrade gracefully when a previously linked envelope was removed or is inaccessible.
      }
    }

    const items: ProjectChangeOrderEsignStatusItem[] = [];
    for (const row of linkedRows) {
      const envelopeId = row.esign_envelope_id;
      if (!envelopeId) continue;
      const lookup = envelopeMap.get(envelopeId);
      const envelope = lookup?.envelope ?? null;
      const safeCert = extractSafeCertificateCode(envelope?.certificateCode);
      const counts = countNonCcSigners(lookup?.signers);
      const rowStatus = row.status as ProjectChangeOrderStatus;
      const needsSync =
        envelope !== null &&
        (rowStatus === 'draft' || rowStatus === 'sent') &&
        (envelope.status === 'completed' || envelope.status === 'declined');
      const needsRelink =
        (rowStatus === 'draft' || rowStatus === 'sent') &&
        (envelope === null || TERMINAL_UNSUCCESSFUL_ENVELOPE_STATUSES.has(envelope.status));
      items.push({
        changeOrderId: row.id,
        code: row.code,
        changeOrderStatus: rowStatus,
        envelopeId,
        envelopeStatus: envelope?.status ?? null,
        sealStatus: envelope?.sealStatus ?? null,
        certificateCode: safeCert,
        certificateVerifyPath: toCertificateVerifyPath(safeCert),
        completedAt: envelope?.completedAt ?? null,
        declinedAt: envelope?.declinedAt ?? null,
        voidedAt: envelope?.voidedAt ?? null,
        expiredAt: envelope?.expiredAt ?? null,
        signedCount: counts.signedCount,
        totalSigners: counts.totalSigners,
        canSync: isManager && !isArchived && needsSync,
        needsSync,
        needsRelink,
      });
    }

    return {
      projectId: project.id,
      signActive: true,
      items,
    };
  },
});

export const projectChangeOrderCommands = [
  projectChangeOrderCreate,
  projectChangeOrderUpdate,
  projectChangeOrderSendToPortal,
  projectChangeOrderRecordInternalDecision,
  projectChangeOrderApply,
  projectChangeOrderCancel,
  projectChangeOrderLinkEsign,
  projectChangeOrderSyncEsign,
] as const;

export const projectChangeOrderQueries = [
  projectChangeOrderList,
  projectChangeOrderGet,
  projectChangeOrderEsignStatus,
] as const;
