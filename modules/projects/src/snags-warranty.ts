// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 37C Slice 1 (#11829): Pre-Handover Snag/Punch List, Post-Handover Warranty,
// Retention Holdback Finance Proposal Bridge, and Periodic Maintenance Task/Playbook Spawning.
// Every state write executes through Runtime.execute() with canonical lock order
// (project -> project_warranty -> project_snag) and decimal.js arithmetic for all money amounts.
import { sql } from 'kysely';
import {
  JOURNAL_VOUCHER_COMMAND,
  PROJECT_SNAG_MAX_PER_PROJECT,
  PROJECT_WARRANTY_MAX_PER_PROJECT,
  auditValue,
  tableWrite,
  vietnamToday,
  zProjectSnagCreateInput,
  zProjectSnagDeleteInput,
  zProjectSnagDispatchWorkOrderInput,
  zProjectSnagGetInput,
  zProjectSnagLinkTaskInput,
  zProjectSnagListInput,
  zProjectSnagTransitionInput,
  zProjectSnagUpdateInput,
  zProjectWarrantyCreateInput,
  zProjectWarrantyDeleteInput,
  zProjectWarrantyListInput,
  zProjectWarrantyMarkRetentionStatusInput,
  zProjectWarrantyRequestRetentionReleaseInput,
  zProjectWarrantySpawnMaintenanceTaskInput,
  zProjectWarrantySummaryInput,
  zProjectWarrantyUpdateInput,
  type ProjectBudgetCurrency,
  type ProjectHandoverSnapshotSnags,
  type ProjectSnagCoverageVerdict,
  type ProjectSnagDeleteResult,
  type ProjectSnagDispatchWorkOrderResult,
  type ProjectSnagItem,
  type ProjectSnagLinkTaskResult,
  type ProjectSnagListResult,
  type ProjectSnagMutateResult,
  type ProjectSnagOrigin,
  type ProjectSnagPhotoAllowedMime,
  type ProjectSnagSeverity,
  type ProjectSnagStatus,
  type ProjectSnagSummary,
  type ProjectWarrantyCurrency,
  type ProjectWarrantyDeleteResult,
  type ProjectWarrantyItem,
  type ProjectWarrantyListResult,
  type ProjectWarrantyMaintenanceCadence,
  type ProjectWarrantyMutateResult,
  type ProjectWarrantyRequestRetentionReleaseResult,
  type ProjectWarrantyRetentionStatus,
  type ProjectWarrantySpawnMaintenanceTaskResult,
  type ProjectWarrantyStatus,
  type ProjectWarrantySummaryResult,
  type SopPlaybookRunNowResult,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { toDateString, toIso } from './expenses.ts';
import { projectsManifest } from './manifest.ts';
import {
  READERS,
  WRITERS,
  assertCanManage,
  assertClientPartyExists,
  assertNotArchived,
  canManageProject,
  formatCostDecimalOutput,
  loadProject,
  memberProfilesMap,
  normalizeExpenseAmountInput,
  ownerDisplayName,
  userOf,
  type MemberProfile,
  type Trx,
} from './shared.ts';

const TABLES = projectsManifest.tables;
const SNAG_COLS = TABLES.ludy_projects.project_snag;
const WARRANTY_COLS = TABLES.ludy_projects.project_warranty;
const VOUCHER_MAX_DIGITS = 15;
const WARRANTY_EXPIRING_SOON_DAYS = 30;
const RESETTABLE_PROPOSAL_STATUSES = new Set(['rejected', 'cancelled', 'failed']);

const projectTarget = (input: { projectId: string }) => ({ type: 'projects.project', id: input.projectId });

const snagNotFound = () =>
  new DomainError('PROJECT_SNAG_NOT_FOUND', 404, 'Không tìm thấy mục lỗi / nghiệm thu (snag) này trong dự án');
const warrantyNotFound = () =>
  new DomainError('PROJECT_WARRANTY_NOT_FOUND', 404, 'Không tìm thấy phiếu bảo hành này trong dự án');

interface RawSnagRow {
  id: string;
  project_id: string;
  warranty_id: string | null;
  portal_link_id: string | null;
  seq_no: number;
  code: string;
  title: string;
  description: string | null;
  location: string | null;
  severity: ProjectSnagSeverity;
  status: ProjectSnagStatus;
  origin: ProjectSnagOrigin;
  tainted: boolean;
  coverage_verdict: ProjectSnagCoverageVerdict;
  reporter_name: string | null;
  reporter_contact: string | null;
  assignee_user_id: string | null;
  linked_task_id: string | null;
  linked_work_order_id: string | null;
  due_on: Date | string | null;
  sla_due_at: Date | string | null;
  photo_storage_key: string | null;
  photo_filename: string | null;
  photo_content_type: ProjectSnagPhotoAllowedMime | null;
  photo_size_bytes: string | number | null;
  resolved_photo_storage_key: string | null;
  resolution_note: string | null;
  fixed_at: Date | string | null;
  verified_by: string | null;
  verified_at: Date | string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RawWarrantyRow {
  id: string;
  project_id: string;
  seq_no: number;
  code: string;
  title: string;
  scope_md: string | null;
  warranty_start_on: Date | string;
  warranty_end_on: Date | string;
  sla_response_hours: number;
  sla_resolution_hours: number | null;
  retention_amount: string;
  retention_currency: ProjectWarrantyCurrency;
  retention_release_due_on: Date | string | null;
  retention_status: ProjectWarrantyRetentionStatus;
  retention_released_at: Date | string | null;
  retention_milestone_id: string | null;
  retention_finance_proposal_id: string | null;
  handover_pack_id: string | null;
  maintenance_cadence: ProjectWarrantyMaintenanceCadence;
  maintenance_next_due_on: Date | string | null;
  maintenance_playbook_id: string | null;
  status: ProjectWarrantyStatus;
  note: string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const SNAG_SELECT_COLS = [
  'id',
  'project_id',
  'warranty_id',
  'portal_link_id',
  'seq_no',
  'code',
  'title',
  'description',
  'location',
  'severity',
  'status',
  'origin',
  'tainted',
  'coverage_verdict',
  'reporter_name',
  'reporter_contact',
  'assignee_user_id',
  'linked_task_id',
  'linked_work_order_id',
  'due_on',
  'sla_due_at',
  'photo_storage_key',
  'photo_filename',
  'photo_content_type',
  'photo_size_bytes',
  'resolved_photo_storage_key',
  'resolution_note',
  'fixed_at',
  'verified_by',
  'verified_at',
  'created_by',
  'created_at',
  'updated_at',
] as const;

const WARRANTY_SELECT_COLS = [
  'id',
  'project_id',
  'seq_no',
  'code',
  'title',
  'scope_md',
  'warranty_start_on',
  'warranty_end_on',
  'sla_response_hours',
  'sla_resolution_hours',
  'retention_amount',
  'retention_currency',
  'retention_release_due_on',
  'retention_status',
  'retention_released_at',
  'retention_milestone_id',
  'retention_finance_proposal_id',
  'handover_pack_id',
  'maintenance_cadence',
  'maintenance_next_due_on',
  'maintenance_playbook_id',
  'status',
  'note',
  'created_by',
  'created_at',
  'updated_at',
] as const;

function normalizeOptionalText(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sliceUtf16Safe(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  let out = '';
  for (const cp of text) {
    if (out.length + cp.length > maxLen) break;
    out += cp;
  }
  return out.trimEnd();
}

function addDaysYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

export function advanceMaintenanceDate(
  baseYmd: string,
  cadence: ProjectWarrantyMaintenanceCadence,
): string | null {
  const monthsByCadence: Record<ProjectWarrantyMaintenanceCadence, number> = {
    none: 0,
    monthly: 1,
    quarterly: 3,
    semi_annual: 6,
    annual: 12,
  };
  const addMonths = monthsByCadence[cadence];
  if (addMonths <= 0) return null;
  const [y, m, d] = baseYmd.split('-').map(Number) as [number, number, number];
  const targetMonthIndex = m - 1 + addMonths;
  const targetYear = y + Math.floor(targetMonthIndex / 12);
  const targetMonth = ((targetMonthIndex % 12) + 12) % 12;
  const lastDayOfTargetMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(d, lastDayOfTargetMonth);
  const dt = new Date(Date.UTC(targetYear, targetMonth, clampedDay));
  return dt.toISOString().slice(0, 10);
}

function normalizeMoney4(raw: string): string {
  const d = money(raw);
  if (!d.isFinite() || d.isNegative()) {
    throw new DomainError('PROJECT_WARRANTY_INVALID_RETENTION', 422, 'Số tiền giữ lại bảo hành không hợp lệ');
  }
  return d.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

function convertRetentionToWholeVnd(
  amount: string,
  currency: ProjectBudgetCurrency,
  exchangeRate: string | null | undefined,
): { vndAmount: string; appliedRate: string | null; originalAmount: string } {
  const amountDec = money(amount);
  const originalAmount = formatCostDecimalOutput(amount) ?? amount;
  if (!amountDec.isFinite() || amountDec.lessThanOrEqualTo(0)) {
    throw new DomainError(
      'PROJECT_WARRANTY_NO_RETENTION',
      422,
      'Phiếu bảo hành không có khoản tiền giữ lại cần giải tỏa',
    );
  }
  if (currency === 'VND') {
    if (exchangeRate !== undefined && exchangeRate !== null) {
      throw new DomainError(
        'PROJECT_WARRANTY_UNEXPECTED_RATE',
        422,
        'Khoản giữ lại bằng VND không sử dụng tỷ giá quy đổi',
      );
    }
    const rounded = amountDec.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
    const vndAmount = rounded.toFixed(0);
    if (rounded.lessThanOrEqualTo(0) || vndAmount.length > VOUCHER_MAX_DIGITS) {
      throw new DomainError(
        'PROJECT_WARRANTY_INVALID_RETENTION',
        422,
        'Số tiền giữ lại quy đổi sang VND không hợp lệ hoặc vượt giới hạn chứng từ',
      );
    }
    return { vndAmount, appliedRate: null, originalAmount };
  }
  if (exchangeRate === undefined || exchangeRate === null) {
    throw new DomainError(
      'PROJECT_WARRANTY_RATE_REQUIRED',
      422,
      'Khoản giữ lại ngoại tệ bắt buộc nhập tỷ giá quy đổi sang VND do người dùng xác nhận',
    );
  }
  const rateDec = money(exchangeRate);
  if (!rateDec.isFinite() || rateDec.lessThanOrEqualTo(0)) {
    throw new DomainError('PROJECT_WARRANTY_RATE_REQUIRED', 422, 'Tỷ giá quy đổi sang VND phải lớn hơn 0');
  }
  const converted = amountDec.mul(rateDec).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  const vndAmount = converted.toFixed(0);
  if (converted.lessThanOrEqualTo(0) || vndAmount.length > VOUCHER_MAX_DIGITS) {
    throw new DomainError(
      'PROJECT_WARRANTY_INVALID_RETENTION',
      422,
      'Số tiền giữ lại quy đổi sang VND vượt quá giới hạn chứng từ kế toán',
    );
  }
  return { vndAmount, appliedRate: exchangeRate, originalAmount };
}

async function isFinanceActive(ctx: Pick<QueryContext, 'installed' | 'appEnabled'>): Promise<boolean> {
  if (!ctx.installed('finance')) return false;
  if (ctx.appEnabled && !(await ctx.appEnabled('finance'))) return false;
  return true;
}

async function assertOrgMemberExists(trx: Trx, orgId: string, userId: string): Promise<void> {
  const found = await trx
    .selectFrom('ludy_kernel.tenant_member')
    .select('user_id')
    .where('org_id', '=', orgId)
    .where('user_id', '=', userId)
    .executeTakeFirst();
  if (!found) {
    throw new DomainError('VALIDATION', 422, 'Người được giao không thuộc tổ chức này');
  }
}

async function assertProjectMilestoneBelongs(
  trx: Trx,
  orgId: string,
  projectId: string,
  milestoneId: string,
): Promise<void> {
  const found = await trx
    .selectFrom('ludy_projects.project_milestone')
    .select('id')
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('id', '=', milestoneId)
    .executeTakeFirst();
  if (!found) {
    throw new DomainError('MILESTONE_NOT_FOUND', 404, 'Không tìm thấy cột mốc này trong dự án');
  }
}

async function assertProjectHandoverPackBelongs(
  trx: Trx,
  orgId: string,
  projectId: string,
  packId: string,
): Promise<void> {
  const found = await trx
    .selectFrom('ludy_projects.project_handover_pack')
    .select('id')
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('id', '=', packId)
    .executeTakeFirst();
  if (!found) {
    throw new DomainError('HANDOVER_PACK_NOT_FOUND', 404, 'Không tìm thấy gói bàn giao này trong dự án');
  }
}

async function assertSopPlaybookUsable(
  trx: Trx,
  orgId: string,
  projectId: string,
  playbookId: string,
): Promise<void> {
  const found = await trx
    .selectFrom('ludy_projects.sop_playbook')
    .select(['id', 'project_id', 'active'])
    .where('org_id', '=', orgId)
    .where('id', '=', playbookId)
    .executeTakeFirst();
  if (!found) {
    throw new DomainError('SOP_PLAYBOOK_NOT_FOUND', 404, 'Không tìm thấy quy trình SOP bảo trì này');
  }
  if (!found.active) {
    throw new DomainError('VALIDATION', 422, 'Quy trình SOP bảo trì đã bị tạm dừng hoặc lưu trữ');
  }
  if (found.project_id !== null && found.project_id !== projectId) {
    throw new DomainError('VALIDATION', 422, 'Quy trình SOP này thuộc dự án khác');
  }
}

/**
 * Per-warranty transaction advisory lock serializing snag create/update (`shared`) against warranty
 * update/delete/retention/maintenance mutations (`exclusive`).
 * Used instead of `SELECT ... FOR SHARE` on `ludy_projects.project_warranty` because PostgreSQL
 * applies `CMD_UPDATE` restrictive RLS policies (`project_warranty_owner_update`) to `FOR SHARE`,
 * which would hide the row from plain project members.
 * Canonical lock order: position/playbook -> project -> warranty advisory -> warranty row -> snag row.
 */
async function lockProjectWarrantyAdvisory(
  trx: Trx,
  orgId: string,
  warrantyId: string,
  mode: 'shared' | 'exclusive',
): Promise<void> {
  const key = sql`pg_catalog.hashtextextended(${`projects.warranty:${orgId.toLowerCase()}:${warrantyId.toLowerCase()}`}, 0)`;
  if (mode === 'exclusive') {
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(${key})`.execute(trx);
  } else {
    await sql`SELECT pg_catalog.pg_advisory_xact_lock_shared(${key})`.execute(trx);
  }
}

async function assertProjectWarrantyBelongs(
  trx: Trx,
  orgId: string,
  projectId: string,
  warrantyId: string,
  lockShare = false,
): Promise<{ id: string; sla_response_hours: number; status: ProjectWarrantyStatus }> {
  if (lockShare) {
    await lockProjectWarrantyAdvisory(trx, orgId, warrantyId, 'shared');
  }
  const found = await trx
    .selectFrom('ludy_projects.project_warranty')
    .select(['id', 'sla_response_hours', 'status'])
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('id', '=', warrantyId)
    .executeTakeFirst();
  if (!found) throw warrantyNotFound();
  if (found.status === 'voided') {
    throw new DomainError('PROJECT_WARRANTY_VOIDED', 409, 'Phiếu bảo hành này đã bị hủy');
  }
  return {
    id: found.id,
    sla_response_hours: found.sla_response_hours,
    status: found.status as ProjectWarrantyStatus,
  };
}

async function assertActiveBudgetLineBelongs(
  trx: Trx,
  orgId: string,
  projectId: string,
  budgetLineId: string,
): Promise<void> {
  const found = await trx
    .selectFrom('ludy_projects.project_budget_line')
    .select(['id', 'status'])
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('id', '=', budgetLineId)
    .executeTakeFirst();
  if (!found) {
    throw new DomainError('PROJECT_BUDGET_LINE_NOT_FOUND', 404, 'Không tìm thấy hạng mục dự toán này trong dự án');
  }
  if (found.status === 'archived') {
    throw new DomainError('PROJECT_BUDGET_LINE_ARCHIVED', 409, 'Hạng mục dự toán đã lưu trữ nên không thể gán');
  }
}

async function isLinkedRetentionProposalBlocking(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'query' | 'installed' | 'appEnabled'>,
  proposalId: string | null,
): Promise<boolean> {
  if (proposalId === null) return false;
  const latest = await loadLatestProposal(ctx.trx, ctx.orgId, proposalId);
  if (latest === null) return true;
  if (RESETTABLE_PROPOSAL_STATUSES.has(latest.status)) return false;
  if (latest.status === 'executed' && (await isFinanceActive(ctx))) {
    try {
      const lookup = await ctx.query<string[]>('finance.documents.voided_proposals', {
        proposalIds: [latest.id],
      });
      if (lookup.status === 'ok' && lookup.value.some((id) => id.toLowerCase() === latest.id.toLowerCase())) {
        return false;
      }
    } catch (err) {
      if (!(err instanceof DomainError) || (err.status !== 404 && err.status !== 403)) {
        throw err;
      }
    }
  }
  return true;
}

async function fetchVisibleTaskIds(
  trx: Trx,
  orgId: string,
  taskIds: readonly string[],
): Promise<Set<string>> {
  const unique = [...new Set(taskIds)];
  if (unique.length === 0) return new Set();
  const visible = await trx
    .selectFrom('ludy_kernel.task')
    .select('id')
    .where('org_id', '=', orgId)
    .where('id', 'in', unique)
    .execute();
  return new Set(visible.map((r) => r.id));
}

function hydrateSnag(
  row: RawSnagRow,
  profiles: ReadonlyMap<string, MemberProfile>,
  visibleTasks: ReadonlySet<string>,
  nowMs: number,
): ProjectSnagItem {
  const slaDueAt = row.sla_due_at !== null ? toIso(row.sla_due_at) : null;
  const slaMs = slaDueAt !== null ? Date.parse(slaDueAt) : Number.NaN;
  const isOpen = row.status === 'open' || row.status === 'in_progress';
  const slaBreached = isOpen && Number.isFinite(slaMs) && slaMs < nowMs;
  const linkedTaskId =
    row.linked_task_id !== null && visibleTasks.has(row.linked_task_id) ? row.linked_task_id : null;

  return {
    id: row.id,
    projectId: row.project_id,
    warrantyId: row.warranty_id,
    portalLinkId: row.portal_link_id,
    seqNo: Number(row.seq_no),
    code: row.code,
    title: row.title,
    description: row.description,
    location: row.location,
    severity: row.severity,
    status: row.status,
    origin: row.origin,
    tainted: Boolean(row.tainted),
    coverageVerdict: row.coverage_verdict,
    reporterName: row.reporter_name,
    reporterContact: row.reporter_contact,
    assigneeUserId: row.assignee_user_id,
    assigneeName: ownerDisplayName(profiles, row.assignee_user_id),
    linkedTaskId,
    linkedWorkOrderId: row.linked_work_order_id,
    dueOn: row.due_on !== null ? toDateString(row.due_on) : null,
    slaDueAt,
    slaBreached,
    hasPhoto: row.photo_storage_key !== null,
    photoFilename: row.photo_filename,
    photoContentType: row.photo_content_type,
    photoSizeBytes: row.photo_size_bytes !== null ? Number(row.photo_size_bytes) : null,
    hasResolvedPhoto: row.resolved_photo_storage_key !== null,
    resolutionNote: row.resolution_note,
    fixedAt: row.fixed_at !== null ? toIso(row.fixed_at) : null,
    verifiedBy: row.verified_by,
    verifiedByName: ownerDisplayName(profiles, row.verified_by),
    verifiedAt: row.verified_at !== null ? toIso(row.verified_at) : null,
    createdBy: row.created_by,
    createdByName: ownerDisplayName(profiles, row.created_by),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function hydrateWarranty(
  row: RawWarrantyRow,
  openSnagCount: number,
  canManage: boolean,
): ProjectWarrantyItem {
  const formattedRetention = formatCostDecimalOutput(row.retention_amount) ?? '0';
  return {
    id: row.id,
    projectId: row.project_id,
    seqNo: Number(row.seq_no),
    code: row.code,
    title: row.title,
    scopeMd: row.scope_md,
    warrantyStartOn: toDateString(row.warranty_start_on),
    warrantyEndOn: toDateString(row.warranty_end_on),
    slaResponseHours: Number(row.sla_response_hours),
    slaResolutionHours: row.sla_resolution_hours !== null ? Number(row.sla_resolution_hours) : null,
    // Strictly redact retention financial fields for non-managing members/viewers.
    retentionAmount: canManage ? formattedRetention : null,
    retentionCurrency: canManage ? row.retention_currency : null,
    retentionReleaseDueOn:
      canManage && row.retention_release_due_on !== null ? toDateString(row.retention_release_due_on) : null,
    retentionStatus: canManage ? row.retention_status : null,
    retentionReleasedAt:
      canManage && row.retention_released_at !== null ? toIso(row.retention_released_at) : null,
    retentionMilestoneId: canManage ? row.retention_milestone_id : null,
    retentionFinanceProposalId: canManage ? row.retention_finance_proposal_id : null,
    handoverPackId: row.handover_pack_id,
    maintenanceCadence: row.maintenance_cadence,
    maintenanceNextDueOn:
      row.maintenance_next_due_on !== null ? toDateString(row.maintenance_next_due_on) : null,
    maintenancePlaybookId: row.maintenance_playbook_id,
    status: row.status,
    note: canManage ? row.note : null,
    openSnagCount,
    createdBy: row.created_by,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export async function loadProjectSnagSummary(
  trx: Trx,
  orgId: string,
  projectId: string,
  now: Date,
): Promise<ProjectSnagSummary> {
  const { rows } = await sql<{
    total: number;
    open_cnt: number;
    in_progress_cnt: number;
    fixed_cnt: number;
    verified_cnt: number;
    wont_fix_cnt: number;
    open_critical_cnt: number;
    portal_defect_cnt: number;
    sla_breached_cnt: number;
  }>`
    SELECT
      pg_catalog.count(*)::int AS total,
      pg_catalog.count(*) FILTER (WHERE ps.status = 'open')::int AS open_cnt,
      pg_catalog.count(*) FILTER (WHERE ps.status = 'in_progress')::int AS in_progress_cnt,
      pg_catalog.count(*) FILTER (WHERE ps.status = 'fixed')::int AS fixed_cnt,
      pg_catalog.count(*) FILTER (WHERE ps.status = 'verified')::int AS verified_cnt,
      pg_catalog.count(*) FILTER (WHERE ps.status = 'wont_fix')::int AS wont_fix_cnt,
      pg_catalog.count(*) FILTER (WHERE ps.status IN ('open', 'in_progress') AND ps.severity = 'critical')::int AS open_critical_cnt,
      pg_catalog.count(*) FILTER (WHERE ps.origin = 'portal_defect')::int AS portal_defect_cnt,
      pg_catalog.count(*) FILTER (WHERE ps.status IN ('open', 'in_progress') AND ps.sla_due_at IS NOT NULL AND ps.sla_due_at < ${now.toISOString()}::timestamptz)::int AS sla_breached_cnt
    FROM ludy_projects.project_snag ps
    WHERE ps.org_id = ${orgId}::uuid
      AND ps.project_id = ${projectId}::uuid`.execute(trx);
  const r = rows[0];
  return {
    total: Number(r?.total ?? 0),
    open: Number(r?.open_cnt ?? 0),
    inProgress: Number(r?.in_progress_cnt ?? 0),
    fixed: Number(r?.fixed_cnt ?? 0),
    verified: Number(r?.verified_cnt ?? 0),
    wontFix: Number(r?.wont_fix_cnt ?? 0),
    openCritical: Number(r?.open_critical_cnt ?? 0),
    portalDefectCount: Number(r?.portal_defect_cnt ?? 0),
    slaBreachedCount: Number(r?.sla_breached_cnt ?? 0),
  };
}

/**
 * Aggregated strictly client-safe snag & warranty summary for Handover Packs (#11829).
 * Omits all retention amounts, internal costs, notes, and staff IDs.
 */
export async function loadProjectHandoverSnagsSnapshot(
  trx: Trx,
  orgId: string,
  projectId: string,
): Promise<ProjectHandoverSnapshotSnags> {
  const [{ rows: snagRows }, { rows: warRows }] = await Promise.all([
    sql<{
      total: number;
      open_cnt: number;
      open_critical_cnt: number;
      fixed_cnt: number;
      verified_cnt: number;
      wont_fix_cnt: number;
    }>`
      SELECT
        pg_catalog.count(*)::int AS total,
        pg_catalog.count(*) FILTER (WHERE ps.status IN ('open', 'in_progress'))::int AS open_cnt,
        pg_catalog.count(*) FILTER (WHERE ps.status IN ('open', 'in_progress', 'fixed') AND ps.severity = 'critical')::int AS open_critical_cnt,
        pg_catalog.count(*) FILTER (WHERE ps.status = 'fixed')::int AS fixed_cnt,
        pg_catalog.count(*) FILTER (WHERE ps.status = 'verified')::int AS verified_cnt,
        pg_catalog.count(*) FILTER (WHERE ps.status = 'wont_fix')::int AS wont_fix_cnt
      FROM ludy_projects.project_snag ps
      WHERE ps.org_id = ${orgId}::uuid
        AND ps.project_id = ${projectId}::uuid`.execute(trx),
    sql<{
      active_count: number;
      latest_end_on: string | null;
    }>`
      SELECT
        pg_catalog.count(*) FILTER (WHERE pw.status = 'active')::int AS active_count,
        pg_catalog.max(pw.warranty_end_on) FILTER (WHERE pw.status = 'active')::text AS latest_end_on
      FROM ludy_projects.project_warranty pw
      WHERE pw.org_id = ${orgId}::uuid
        AND pw.project_id = ${projectId}::uuid`.execute(trx),
  ]);
  const s = snagRows[0];
  const w = warRows[0];
  return {
    totalSnags: Number(s?.total ?? 0),
    openSnagCount: Number(s?.open_cnt ?? 0),
    openCriticalSnagCount: Number(s?.open_critical_cnt ?? 0),
    fixedSnagCount: Number(s?.fixed_cnt ?? 0),
    verifiedSnagCount: Number(s?.verified_cnt ?? 0),
    wontFixSnagCount: Number(s?.wont_fix_cnt ?? 0),
    activeWarrantyCount: Number(w?.active_count ?? 0),
    latestWarrantyEndOn: w?.latest_end_on ?? null,
  };
}

async function loadOpenSnagCountByWarranty(
  trx: Trx,
  orgId: string,
  projectId: string,
): Promise<Map<string, number>> {
  const { rows } = await sql<{ warranty_id: string; cnt: number }>`
    SELECT ps.warranty_id, pg_catalog.count(*)::int AS cnt
    FROM ludy_projects.project_snag ps
    WHERE ps.org_id = ${orgId}::uuid
      AND ps.project_id = ${projectId}::uuid
      AND ps.warranty_id IS NOT NULL
      AND ps.status IN ('open', 'in_progress')
    GROUP BY ps.warranty_id`.execute(trx);
  return new Map(rows.map((r) => [r.warranty_id, Number(r.cnt)]));
}

async function loadLatestProposal(
  trx: Trx,
  orgId: string,
  rootProposalId: string,
): Promise<{ id: string; status: string } | null> {
  const { rows } = await sql<{ id: string; status: string }>`
    WITH RECURSIVE chain(id, status, depth, created_at, path) AS (
      SELECT p.id, p.status, 0, p.created_at, ARRAY[p.id]
      FROM ludy_kernel.proposal p
      WHERE p.org_id = ${orgId}::uuid
        AND p.id = ${rootProposalId}::uuid
      UNION ALL
      SELECT nxt.id, nxt.status, c.depth + 1, nxt.created_at, c.path || nxt.id
      FROM chain c
      JOIN ludy_kernel.proposal nxt
        ON nxt.org_id = ${orgId}::uuid
       AND nxt.resubmitted_from = c.id
      WHERE c.depth < 20
        AND NOT (nxt.id = ANY(c.path))
    )
    SELECT id, status FROM chain ORDER BY depth DESC, created_at DESC LIMIT 1`.execute(trx);
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// Snag / Punch List Queries & Commands
// ---------------------------------------------------------------------------

export const projectSnagList = defineQuery({
  name: 'projects.snag.list',
  input: zProjectSnagListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectSnagListResult> => {
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId);
    const now = new Date();

    let countQ = ctx.trx
      .selectFrom('ludy_projects.project_snag')
      .select(({ fn }) => fn.countAll<string>().as('cnt'))
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id);
    let rowsQ = ctx.trx
      .selectFrom('ludy_projects.project_snag')
      .select(SNAG_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id);

    if (input.status !== undefined) {
      countQ = countQ.where('status', '=', input.status);
      rowsQ = rowsQ.where('status', '=', input.status);
    }
    if (input.severity !== undefined) {
      countQ = countQ.where('severity', '=', input.severity);
      rowsQ = rowsQ.where('severity', '=', input.severity);
    }
    if (input.origin !== undefined) {
      countQ = countQ.where('origin', '=', input.origin);
      rowsQ = rowsQ.where('origin', '=', input.origin);
    }
    if (input.warrantyId !== undefined) {
      countQ = countQ.where('warranty_id', '=', input.warrantyId);
      rowsQ = rowsQ.where('warranty_id', '=', input.warrantyId);
    }
    if (input.coverageVerdict !== undefined) {
      countQ = countQ.where('coverage_verdict', '=', input.coverageVerdict);
      rowsQ = rowsQ.where('coverage_verdict', '=', input.coverageVerdict);
    }

    const [countRow, rows, summary] = await Promise.all([
      countQ.executeTakeFirst(),
      rowsQ
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(input.limit)
        .offset(input.offset)
        .execute() as Promise<RawSnagRow[]>,
      loadProjectSnagSummary(ctx.trx, ctx.orgId, project.id, now),
    ]);

    const userIds = new Set<string>();
    const taskIds: string[] = [];
    for (const r of rows) {
      if (r.assignee_user_id) userIds.add(r.assignee_user_id);
      if (r.verified_by) userIds.add(r.verified_by);
      if (r.created_by) userIds.add(r.created_by);
      if (r.linked_task_id) taskIds.push(r.linked_task_id);
    }
    const [profiles, visibleTasks] = await Promise.all([
      memberProfilesMap(ctx.trx, [...userIds]),
      fetchVisibleTaskIds(ctx.trx, ctx.orgId, taskIds),
    ]);

    const nowMs = now.getTime();
    return {
      projectId: project.id,
      items: rows.map((r) => hydrateSnag(r, profiles, visibleTasks, nowMs)),
      total: Number(countRow?.cnt ?? 0),
      summary,
    };
  },
});

export const projectSnagGet = defineQuery({
  name: 'projects.snag.get',
  input: zProjectSnagGetInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectSnagMutateResult> => {
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId);
    const now = new Date();
    const [row, summary] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_projects.project_snag')
        .select(SNAG_SELECT_COLS)
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', input.snagId)
        .executeTakeFirst() as Promise<RawSnagRow | undefined>,
      loadProjectSnagSummary(ctx.trx, ctx.orgId, project.id, now),
    ]);
    if (!row) throw snagNotFound();

    const userIds = [row.assignee_user_id, row.verified_by, row.created_by].filter(
      (id): id is string => id !== null,
    );
    const [profiles, visibleTasks] = await Promise.all([
      memberProfilesMap(ctx.trx, userIds),
      row.linked_task_id ? fetchVisibleTaskIds(ctx.trx, ctx.orgId, [row.linked_task_id]) : Promise.resolve(new Set<string>()),
    ]);

    return {
      snag: hydrateSnag(row, profiles, visibleTasks, now.getTime()),
      summary,
    };
  },
});

export const projectSnagCreate = defineCommand({
  name: 'projects.snag.create',
  input: zProjectSnagCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_snag', [
      'org_id',
      'project_id',
      'warranty_id',
      'seq_no',
      'code',
      'title',
      'description',
      'location',
      'severity',
      'status',
      'origin',
      'tainted',
      'coverage_verdict',
      'reporter_name',
      'reporter_contact',
      'assignee_user_id',
      'due_on',
      'sla_due_at',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectSnagMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    let slaDueAt: Date | null = null;
    if (input.warrantyId) {
      const war = await assertProjectWarrantyBelongs(ctx.trx, ctx.orgId, project.id, input.warrantyId, true);
      slaDueAt = new Date(ctx.now.getTime() + war.sla_response_hours * 3_600_000);
    }
    if (input.assigneeUserId) {
      await assertOrgMemberExists(ctx.trx, ctx.orgId, input.assigneeUserId);
    }

    const seqLockKey = `projects.snag.seq:${ctx.orgId}:${project.id}`;
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${seqLockKey}, 0))`.execute(
      ctx.trx,
    );

    const { rows: statsRows } = await sql<{ cnt: number; max_seq: number }>`
      SELECT
        pg_catalog.count(*)::int AS cnt,
        COALESCE(pg_catalog.max(ps.seq_no), 0)::int AS max_seq
      FROM ludy_projects.project_snag ps
      WHERE ps.org_id = ${ctx.orgId}::uuid
        AND ps.project_id = ${project.id}::uuid`.execute(ctx.trx);

    const existingCount = Number(statsRows[0]?.cnt ?? 0);
    if (existingCount >= PROJECT_SNAG_MAX_PER_PROJECT) {
      throw new DomainError(
        'PROJECT_SNAGS_MAX',
        422,
        `Dự án đã đạt giới hạn tối đa ${PROJECT_SNAG_MAX_PER_PROJECT} mục lỗi / nghiệm thu`,
      );
    }

    const nextSeq = Number(statsRows[0]?.max_seq ?? 0) + 1;
    const code = `SNAG-${String(nextSeq).padStart(3, '0')}`;

    const inserted = (await ctx.trx
      .insertInto('ludy_projects.project_snag')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        warranty_id: input.warrantyId ?? null,
        seq_no: nextSeq,
        code,
        title: input.title.trim(),
        description: normalizeOptionalText(input.description) ?? null,
        location: normalizeOptionalText(input.location) ?? null,
        severity: input.severity,
        status: 'open',
        origin: 'internal',
        tainted: false,
        coverage_verdict: input.coverageVerdict,
        reporter_name: normalizeOptionalText(input.reporterName) ?? null,
        reporter_contact: normalizeOptionalText(input.reporterContact) ?? null,
        assignee_user_id: input.assigneeUserId ?? null,
        due_on: input.dueOn ?? null,
        sla_due_at: slaDueAt,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(SNAG_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawSnagRow;

    const userIds = [inserted.assignee_user_id, inserted.created_by].filter((id): id is string => id !== null);
    const [profiles, summary] = await Promise.all([
      memberProfilesMap(ctx.trx, userIds),
      loadProjectSnagSummary(ctx.trx, ctx.orgId, project.id, ctx.now),
    ]);

    ctx.audit({
      projectId: project.id,
      snagId: inserted.id,
      code: inserted.code,
      severity: inserted.severity,
      title: auditValue(SNAG_COLS, 'title', inserted.title),
    });
    await ctx.activity('projects.project', project.id, 'projects.snag.created', `Ghi nhận mục lỗi ${inserted.code}`);

    return {
      snag: hydrateSnag(inserted, profiles, new Set(), ctx.now.getTime()),
      summary,
    };
  },
});

export const projectSnagUpdate = defineCommand({
  name: 'projects.snag.update',
  input: zProjectSnagUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_snag', [
      'title',
      'description',
      'location',
      'severity',
      'warranty_id',
      'coverage_verdict',
      'assignee_user_id',
      'due_on',
      'sla_due_at',
      'resolution_note',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectSnagMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    // Canonical lock order (project -> warranty advisory -> snag): acquire shared advisory lock on target warranty before locking snag FOR UPDATE.
    const targetWarranty =
      input.warrantyId !== undefined && input.warrantyId !== null
        ? await assertProjectWarrantyBelongs(ctx.trx, ctx.orgId, project.id, input.warrantyId, true)
        : null;

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_snag')
      .select(SNAG_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.snagId)
      .forUpdate()
      .executeTakeFirst()) as RawSnagRow | undefined;
    if (!existing) throw snagNotFound();

    if (
      input.severity !== undefined &&
      (existing.severity === 'critical' || input.severity === 'critical') &&
      input.severity !== existing.severity &&
      !canManageProject(ctx.role, userId, project.owner_user_id)
    ) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ người phụ trách dự án, quản trị viên hoặc chủ sở hữu mới được thay đổi mức độ liên quan đến lỗi nghiêm trọng',
      );
    }

    if (
      input.warrantyId !== undefined &&
      input.warrantyId !== existing.warranty_id &&
      (existing.warranty_id !== null || existing.origin === 'portal_defect') &&
      !canManageProject(ctx.role, userId, project.owner_user_id)
    ) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ người phụ trách dự án, quản trị viên hoặc chủ sở hữu mới được gỡ hoặc thay đổi liên kết phiếu bảo hành của mục lỗi',
      );
    }

    let nextSlaDueAt = existing.sla_due_at;
    if (input.warrantyId !== undefined) {
      if (input.warrantyId === null) {
        nextSlaDueAt = null;
      } else if (input.warrantyId !== existing.warranty_id && targetWarranty !== null) {
        const baseMs = new Date(existing.created_at).getTime();
        nextSlaDueAt = new Date(baseMs + targetWarranty.sla_response_hours * 3_600_000);
      }
    }
    if (input.assigneeUserId !== undefined && input.assigneeUserId !== null) {
      await assertOrgMemberExists(ctx.trx, ctx.orgId, input.assigneeUserId);
    }

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_snag')
      .set({
        ...(input.title !== undefined ? { title: input.title.trim() } : {}),
        ...(input.description !== undefined ? { description: normalizeOptionalText(input.description) ?? null } : {}),
        ...(input.location !== undefined ? { location: normalizeOptionalText(input.location) ?? null } : {}),
        ...(input.severity !== undefined ? { severity: input.severity } : {}),
        ...(input.warrantyId !== undefined ? { warranty_id: input.warrantyId, sla_due_at: nextSlaDueAt } : {}),
        ...(input.coverageVerdict !== undefined ? { coverage_verdict: input.coverageVerdict } : {}),
        ...(input.assigneeUserId !== undefined ? { assignee_user_id: input.assigneeUserId } : {}),
        ...(input.dueOn !== undefined ? { due_on: input.dueOn } : {}),
        ...(input.resolutionNote !== undefined
          ? { resolution_note: normalizeOptionalText(input.resolutionNote) ?? null }
          : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(SNAG_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawSnagRow;

    const userIds = [updated.assignee_user_id, updated.verified_by, updated.created_by].filter(
      (id): id is string => id !== null,
    );
    const [profiles, visibleTasks, summary] = await Promise.all([
      memberProfilesMap(ctx.trx, userIds),
      updated.linked_task_id
        ? fetchVisibleTaskIds(ctx.trx, ctx.orgId, [updated.linked_task_id])
        : Promise.resolve(new Set<string>()),
      loadProjectSnagSummary(ctx.trx, ctx.orgId, project.id, ctx.now),
    ]);

    ctx.audit({
      projectId: project.id,
      snagId: updated.id,
      code: updated.code,
      severity: updated.severity,
      coverageVerdict: updated.coverage_verdict,
      title: auditValue(SNAG_COLS, 'title', updated.title),
    });

    return {
      snag: hydrateSnag(updated, profiles, visibleTasks, ctx.now.getTime()),
      summary,
    };
  },
});

export const projectSnagTransition = defineCommand({
  name: 'projects.snag.transition',
  input: zProjectSnagTransitionInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_snag', [
      'status',
      'resolution_note',
      'fixed_at',
      'verified_by',
      'verified_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectSnagMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_snag')
      .select(SNAG_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.snagId)
      .forUpdate()
      .executeTakeFirst()) as RawSnagRow | undefined;
    if (!existing) throw snagNotFound();

    const requiresManagerTransition =
      input.status === 'verified' || (input.status === 'wont_fix' && existing.severity === 'critical');
    if (requiresManagerTransition && !canManageProject(ctx.role, userId, project.owner_user_id)) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ người phụ trách dự án, quản trị viên hoặc chủ sở hữu mới xác nhận hoàn tất nghiệm thu hoặc đóng lỗi nghiêm trọng',
      );
    }

    const nextFixedAt =
      input.status === 'fixed' || input.status === 'verified'
        ? (existing.fixed_at ?? ctx.now)
        : input.status === 'open' || input.status === 'in_progress'
          ? null
          : existing.fixed_at;

    const nextVerifiedBy = input.status === 'verified' ? userId : null;
    const nextVerifiedAt = input.status === 'verified' ? ctx.now : null;

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_snag')
      .set({
        status: input.status,
        ...(input.resolutionNote !== undefined
          ? { resolution_note: normalizeOptionalText(input.resolutionNote) ?? null }
          : {}),
        fixed_at: nextFixedAt,
        verified_by: nextVerifiedBy,
        verified_at: nextVerifiedAt,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(SNAG_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawSnagRow;

    const userIds = [updated.assignee_user_id, updated.verified_by, updated.created_by].filter(
      (id): id is string => id !== null,
    );
    const [profiles, visibleTasks, summary] = await Promise.all([
      memberProfilesMap(ctx.trx, userIds),
      updated.linked_task_id
        ? fetchVisibleTaskIds(ctx.trx, ctx.orgId, [updated.linked_task_id])
        : Promise.resolve(new Set<string>()),
      loadProjectSnagSummary(ctx.trx, ctx.orgId, project.id, ctx.now),
    ]);

    ctx.audit({
      projectId: project.id,
      snagId: updated.id,
      code: updated.code,
      fromStatus: existing.status,
      toStatus: updated.status,
    });
    await ctx.emit('projects.snag.transitioned', {
      projectId: project.id,
      snagId: updated.id,
      code: updated.code,
      fromStatus: existing.status,
      toStatus: updated.status,
    });

    return {
      snag: hydrateSnag(updated, profiles, visibleTasks, ctx.now.getTime()),
      summary,
    };
  },
});

export const projectSnagDelete = defineCommand({
  name: 'projects.snag.delete',
  input: zProjectSnagDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_snag', ['org_id', 'project_id', 'id']),
    // Deleting a snag with an uploaded photo fires project_snag_enqueue_blob_cleanup.
    tableWrite(TABLES, 'ludy_projects', 'task_attachment_blob_cleanup', ['org_id', 'storage_key', 'queued_at', 'not_before']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectSnagDeleteResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_snag')
      .select(['id', 'code', 'severity', 'created_by'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.snagId)
      .forUpdate()
      .executeTakeFirst()) as
      | { id: string; code: string; severity: ProjectSnagSeverity; created_by: string | null }
      | undefined;
    if (!existing) throw snagNotFound();

    const isManager = canManageProject(ctx.role, userId, project.owner_user_id);
    if (!isManager && (existing.severity === 'critical' || existing.created_by !== userId)) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        existing.severity === 'critical'
          ? 'Chỉ người phụ trách dự án, quản trị viên hoặc chủ sở hữu mới xóa được mục lỗi nghiêm trọng'
          : 'Chỉ người tạo, người phụ trách dự án, quản trị viên hoặc chủ sở hữu mới xóa được mục lỗi này',
      );
    }

    await ctx.trx
      .deleteFrom('ludy_projects.project_snag')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .execute();

    const summary = await loadProjectSnagSummary(ctx.trx, ctx.orgId, project.id, ctx.now);

    ctx.audit({
      projectId: project.id,
      snagId: existing.id,
      code: existing.code,
    });

    return { deleted: true, snagId: existing.id, summary };
  },
});

// Calls projects.task.create via ctx.run when taskId is omitted (which omits writes), so omits writes here.
export const projectSnagLinkTask = defineCommand({
  name: 'projects.snag.link_task',
  input: zProjectSnagLinkTaskInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectSnagLinkTaskResult> => {
    // Canonical lock order (position -> project -> snag): read unlocked before nested projects.task.create,
    // then lock project -> snag and re-verify invariants after nested creation so any failure rolls back atomically.
    const initialProject = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertNotArchived(initialProject);

    const initialSnag = (await ctx.trx
      .selectFrom('ludy_projects.project_snag')
      .select(SNAG_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', initialProject.id)
      .where('id', '=', input.snagId)
      .executeTakeFirst()) as RawSnagRow | undefined;
    if (!initialSnag) throw snagNotFound();

    let resolvedTaskId: string;
    let createdTask = false;
    if (input.taskId !== undefined) {
      const found = await ctx.trx
        .selectFrom('ludy_projects.project_task as pt')
        .innerJoin('ludy_kernel.task as t', (join) =>
          join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'),
        )
        .select('pt.task_id')
        .where('pt.org_id', '=', ctx.orgId)
        .where('pt.project_id', '=', initialProject.id)
        .where('pt.task_id', '=', input.taskId)
        .executeTakeFirst();
      if (!found) {
        throw new DomainError('PROJECT_TASK_NOT_FOUND', 404, 'Không tìm thấy công việc được chọn trong dự án');
      }
      resolvedTaskId = found.task_id;
    } else {
      if (initialSnag.linked_task_id !== null) {
        throw new DomainError(
          'PROJECT_SNAG_TASK_ALREADY_LINKED',
          409,
          'Mục lỗi này đã được liên kết với một công việc trong dự án',
        );
      }
      const taskTitle = sliceUtf16Safe(`[${initialSnag.code}] ${initialSnag.title}`, 300);
      const descParts: string[] = [];
      if (initialSnag.location) descParts.push(`Vị trí: ${initialSnag.location}`);
      if (initialSnag.description) descParts.push(initialSnag.description);
      const dueIso = initialSnag.due_on !== null ? `${toDateString(initialSnag.due_on)}T10:00:00.000Z` : undefined;
      const created = await ctx.run<{ projectId: string; taskId: string }>('projects.task.create', {
        projectId: initialProject.id,
        title: taskTitle,
        ...(descParts.length > 0 ? { description: sliceUtf16Safe(descParts.join('\n\n'), 10000) } : {}),
        assigneePositionId: input.assigneePositionId ?? null,
        ...(dueIso ? { due: dueIso } : {}),
        priority: initialSnag.severity === 'critical' ? 'urgent' : initialSnag.severity === 'major' ? 'high' : 'medium',
        issueType: 'bug',
      });
      resolvedTaskId = created.taskId;
      createdTask = true;
    }

    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);
    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_snag')
      .select(SNAG_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.snagId)
      .forUpdate()
      .executeTakeFirst()) as RawSnagRow | undefined;
    if (!existing) throw snagNotFound();
    if (createdTask && existing.linked_task_id !== null) {
      throw new DomainError(
        'PROJECT_SNAG_TASK_ALREADY_LINKED',
        409,
        'Mục lỗi này đã được liên kết với một công việc trong dự án',
      );
    }

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_snag')
      .set({
        linked_task_id: resolvedTaskId,
        status: existing.status === 'open' ? 'in_progress' : existing.status,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(SNAG_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawSnagRow;

    const userIds = [updated.assignee_user_id, updated.verified_by, updated.created_by].filter(
      (id): id is string => id !== null,
    );
    const profiles = await memberProfilesMap(ctx.trx, userIds);

    ctx.audit({
      projectId: project.id,
      snagId: updated.id,
      code: updated.code,
      taskId: resolvedTaskId,
      createdTask,
    });

    return {
      snag: hydrateSnag(updated, profiles, new Set([resolvedTaskId]), ctx.now.getTime()),
      taskId: resolvedTaskId,
      createdTask,
    };
  },
});

// Creates a draft subcontractor work order directly (status = 'draft', zero one-time secrets) so
// projects.snag.dispatch_work_order stays idempotent; managers issue the external link via
// projects.work_order.rotate_link after reviewing the draft.
export const projectSnagDispatchWorkOrder = defineCommand({
  name: 'projects.snag.dispatch_work_order',
  input: zProjectSnagDispatchWorkOrderInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_work_order', [
      'org_id',
      'project_id',
      'task_id',
      'milestone_id',
      'budget_line_id',
      'vendor_party_id',
      'vendor_name',
      'vendor_kind',
      'vendor_contact',
      'vendor_tax_code',
      'title',
      'scope_md',
      'agreed_amount',
      'currency',
      'vat_rate',
      'due_on',
      'status',
      'payable_status',
      'token_hash',
      'link_expires_at',
      'link_revoked_at',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_snag', ['linked_work_order_id', 'status', 'updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectSnagDispatchWorkOrderResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);
    assertCanManage(ctx, project, userId);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_snag')
      .select(SNAG_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.snagId)
      .forUpdate()
      .executeTakeFirst()) as RawSnagRow | undefined;
    if (!existing) throw snagNotFound();

    if (existing.linked_work_order_id !== null) {
      const linkedWo = await ctx.trx
        .selectFrom('ludy_projects.project_work_order')
        .select('status')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', existing.linked_work_order_id)
        .executeTakeFirst();
      if (linkedWo && linkedWo.status !== 'cancelled') {
        throw new DomainError(
          'PROJECT_SNAG_WORK_ORDER_ALREADY_LINKED',
          409,
          'Mục lỗi này đã được điều phối lệnh giao việc thầu phụ trước đó',
        );
      }
    }

    const currency = (input.currency ?? project.budget_currency) as ProjectWarrantyCurrency;
    if (currency !== project.budget_currency) {
      throw new DomainError(
        'PROJECT_WORK_ORDER_CURRENCY_MISMATCH',
        422,
        'Đơn vị tiền tệ của lệnh giao việc phải khớp với tiền tệ dự toán của dự án',
      );
    }
    if (input.milestoneId) {
      await assertProjectMilestoneBelongs(ctx.trx, ctx.orgId, project.id, input.milestoneId);
    }
    if (input.budgetLineId) {
      await assertActiveBudgetLineBelongs(ctx.trx, ctx.orgId, project.id, input.budgetLineId);
    }
    if (input.vendorPartyId) {
      await assertClientPartyExists(ctx.trx, ctx.orgId, input.vendorPartyId);
    }

    const woTitle = sliceUtf16Safe(`[Khắc phục ${existing.code}] ${existing.title}`, 200);
    const defaultScope = [
      existing.location ? `Vị trí: ${existing.location}` : null,
      existing.description,
    ]
      .filter((s): s is string => s !== null && s.length > 0)
      .join('\n\n');
    const agreedAmount = normalizeExpenseAmountInput(input.agreedAmount);
    const dueOn = input.dueOn ?? (existing.due_on !== null ? toDateString(existing.due_on) : null);

    const insertedWo = await ctx.trx
      .insertInto('ludy_projects.project_work_order')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        task_id: existing.linked_task_id,
        milestone_id: input.milestoneId ?? null,
        budget_line_id: input.budgetLineId ?? null,
        vendor_party_id: input.vendorPartyId ?? null,
        vendor_name: input.vendorName.trim(),
        vendor_kind: input.vendorKind,
        vendor_contact: normalizeOptionalText(input.vendorContact) ?? null,
        vendor_tax_code: normalizeOptionalText(input.vendorTaxCode) ?? null,
        title: woTitle,
        scope_md: input.scopeMd ?? (defaultScope.length > 0 ? sliceUtf16Safe(defaultScope, 8000) : null),
        agreed_amount: agreedAmount,
        currency,
        vat_rate: input.vatRate,
        due_on: dueOn,
        status: 'draft',
        payable_status: 'none',
        token_hash: null,
        link_expires_at: null,
        link_revoked_at: null,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_snag')
      .set({
        linked_work_order_id: insertedWo.id,
        status: existing.status === 'open' ? 'in_progress' : existing.status,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(SNAG_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawSnagRow;

    const userIds = [updated.assignee_user_id, updated.verified_by, updated.created_by].filter(
      (id): id is string => id !== null,
    );
    const [profiles, visibleTasks] = await Promise.all([
      memberProfilesMap(ctx.trx, userIds),
      updated.linked_task_id
        ? fetchVisibleTaskIds(ctx.trx, ctx.orgId, [updated.linked_task_id])
        : Promise.resolve(new Set<string>()),
    ]);

    ctx.audit({
      projectId: project.id,
      snagId: updated.id,
      code: updated.code,
      workOrderId: insertedWo.id,
    });
    await ctx.emit('projects.work_order.created', {
      projectId: project.id,
      workOrderId: insertedWo.id,
      status: 'draft',
      agreedAmount,
      currency,
    });

    return {
      snag: hydrateSnag(updated, profiles, visibleTasks, ctx.now.getTime()),
      workOrderId: insertedWo.id,
      magicUrl: null,
    };
  },
});

// ---------------------------------------------------------------------------
// Warranty & Retention Holdback Queries & Commands
// ---------------------------------------------------------------------------

export const projectWarrantyList = defineQuery({
  name: 'projects.warranty.list',
  input: zProjectWarrantyListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectWarrantyListResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId);
    const canManage = canManageProject(ctx.role, userId, project.owner_user_id);

    let q = ctx.trx
      .selectFrom('ludy_projects.project_warranty')
      .select(WARRANTY_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id);

    if (input.status !== undefined) {
      q = q.where('status', '=', input.status);
    } else if (!input.includeVoided) {
      q = q.where('status', '<>', 'voided');
    }

    const [rows, snagCounts] = await Promise.all([
      q.orderBy('seq_no', 'asc').orderBy('id', 'asc').execute() as Promise<RawWarrantyRow[]>,
      loadOpenSnagCountByWarranty(ctx.trx, ctx.orgId, project.id),
    ]);

    return {
      projectId: project.id,
      canManage,
      items: rows.map((r) => hydrateWarranty(r, snagCounts.get(r.id) ?? 0, canManage)),
    };
  },
});

export const projectWarrantySummary = defineQuery({
  name: 'projects.warranty.summary',
  input: zProjectWarrantySummaryInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectWarrantySummaryResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId);
    const canManage = canManageProject(ctx.role, userId, project.owner_user_id);
    const now = new Date();
    const todayVn = vietnamToday(now);
    const expiringCutoffVn = addDaysYmd(todayVn, WARRANTY_EXPIRING_SOON_DAYS);

    const [warranties, snagSummary] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_projects.project_warranty')
        .select([
          'status',
          'warranty_end_on',
          'retention_amount',
          'retention_currency',
          'retention_status',
          'retention_release_due_on',
          'maintenance_next_due_on',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('status', '<>', 'voided')
        .execute(),
      loadProjectSnagSummary(ctx.trx, ctx.orgId, project.id, now),
    ]);

    let activeCount = 0;
    let expiringSoonCount = 0;
    let expiredCount = 0;
    let nextRetentionDueOn: string | null = null;
    let nextMaintenanceDueOn: string | null = null;

    const heldByCur = new Map<string, InstanceType<typeof Decimal>>();
    const proposedByCur = new Map<string, InstanceType<typeof Decimal>>();
    const releasedByCur = new Map<string, InstanceType<typeof Decimal>>();

    for (const w of warranties) {
      const endOn = toDateString(w.warranty_end_on);
      if (w.status === 'active') {
        activeCount += 1;
        if (endOn < todayVn) {
          expiredCount += 1;
        } else if (endOn <= expiringCutoffVn) {
          expiringSoonCount += 1;
        }
        if (w.maintenance_next_due_on !== null) {
          const mDue = toDateString(w.maintenance_next_due_on);
          if (nextMaintenanceDueOn === null || mDue < nextMaintenanceDueOn) {
            nextMaintenanceDueOn = mDue;
          }
        }
      } else if (w.status === 'expired') {
        expiredCount += 1;
      }

      if (canManage) {
        const retDec = money(w.retention_amount);
        if (retDec.greaterThan(0)) {
          if (w.retention_status === 'held') {
            heldByCur.set(
              w.retention_currency,
              (heldByCur.get(w.retention_currency) ?? new Decimal(0)).plus(retDec),
            );
            if (w.retention_release_due_on !== null) {
              const rDue = toDateString(w.retention_release_due_on);
              if (nextRetentionDueOn === null || rDue < nextRetentionDueOn) {
                nextRetentionDueOn = rDue;
              }
            }
          } else if (w.retention_status === 'release_proposed') {
            proposedByCur.set(
              w.retention_currency,
              (proposedByCur.get(w.retention_currency) ?? new Decimal(0)).plus(retDec),
            );
          } else if (w.retention_status === 'released') {
            releasedByCur.set(
              w.retention_currency,
              (releasedByCur.get(w.retention_currency) ?? new Decimal(0)).plus(retDec),
            );
          }
        }
      }
    }

    const toRecord = (m: Map<string, InstanceType<typeof Decimal>>): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const [k, v] of m) out[k] = v.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
      return out;
    };

    return {
      projectId: project.id,
      canManage,
      totalCount: warranties.length,
      activeCount,
      expiringSoonCount,
      expiredCount,
      retentionHeldByCurrency: canManage ? toRecord(heldByCur) : null,
      retentionProposedByCurrency: canManage ? toRecord(proposedByCur) : null,
      retentionReleasedByCurrency: canManage ? toRecord(releasedByCur) : null,
      openSnagCount: snagSummary.open + snagSummary.inProgress,
      openCriticalSnagCount: snagSummary.openCritical,
      slaBreachedSnagCount: snagSummary.slaBreachedCount,
      nextRetentionDueOn: canManage ? nextRetentionDueOn : null,
      nextMaintenanceDueOn,
    };
  },
});

export const projectWarrantyCreate = defineCommand({
  name: 'projects.warranty.create',
  input: zProjectWarrantyCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_warranty', [
      'org_id',
      'project_id',
      'seq_no',
      'code',
      'title',
      'scope_md',
      'warranty_start_on',
      'warranty_end_on',
      'sla_response_hours',
      'sla_resolution_hours',
      'retention_amount',
      'retention_currency',
      'retention_release_due_on',
      'retention_status',
      'retention_milestone_id',
      'handover_pack_id',
      'maintenance_cadence',
      'maintenance_next_due_on',
      'maintenance_playbook_id',
      'status',
      'note',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectWarrantyMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);
    assertCanManage(ctx, project, userId);

    if (input.warrantyEndOn < input.warrantyStartOn) {
      throw new DomainError(
        'PROJECT_WARRANTY_INVALID_DATES',
        422,
        'Ngày kết thúc bảo hành phải lớn hơn hoặc bằng ngày bắt đầu bảo hành',
      );
    }

    const retentionNormalized = normalizeMoney4(input.retentionAmount);
    const hasRetention = money(retentionNormalized).greaterThan(0);
    const retentionStatus: ProjectWarrantyRetentionStatus = hasRetention ? 'held' : 'none';
    const retentionCurrency: ProjectWarrantyCurrency =
      input.retentionCurrency ?? (project.budget_currency as ProjectWarrantyCurrency);
    const retentionReleaseDueOn = hasRetention
      ? (input.retentionReleaseDueOn ?? input.warrantyEndOn)
      : null;

    if (input.retentionMilestoneId) {
      await assertProjectMilestoneBelongs(ctx.trx, ctx.orgId, project.id, input.retentionMilestoneId);
    }
    if (input.handoverPackId) {
      await assertProjectHandoverPackBelongs(ctx.trx, ctx.orgId, project.id, input.handoverPackId);
    }
    if (input.maintenancePlaybookId) {
      await assertSopPlaybookUsable(ctx.trx, ctx.orgId, project.id, input.maintenancePlaybookId);
    }

    const seqLockKey = `projects.warranty.seq:${ctx.orgId}:${project.id}`;
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${seqLockKey}, 0))`.execute(
      ctx.trx,
    );

    const { rows: statsRows } = await sql<{ cnt: number; max_seq: number }>`
      SELECT
        pg_catalog.count(*)::int AS cnt,
        COALESCE(pg_catalog.max(pw.seq_no), 0)::int AS max_seq
      FROM ludy_projects.project_warranty pw
      WHERE pw.org_id = ${ctx.orgId}::uuid
        AND pw.project_id = ${project.id}::uuid`.execute(ctx.trx);

    if (Number(statsRows[0]?.cnt ?? 0) >= PROJECT_WARRANTY_MAX_PER_PROJECT) {
      throw new DomainError(
        'PROJECT_WARRANTIES_MAX',
        422,
        `Dự án đã đạt giới hạn tối đa ${PROJECT_WARRANTY_MAX_PER_PROJECT} phiếu bảo hành`,
      );
    }

    const nextSeq = Number(statsRows[0]?.max_seq ?? 0) + 1;
    const code = `WAR-${String(nextSeq).padStart(3, '0')}`;
    const maintenanceNextDueOn =
      input.maintenanceCadence !== 'none'
        ? (input.maintenanceNextDueOn ?? advanceMaintenanceDate(input.warrantyStartOn, input.maintenanceCadence))
        : null;

    const inserted = (await ctx.trx
      .insertInto('ludy_projects.project_warranty')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        seq_no: nextSeq,
        code,
        title: input.title.trim(),
        scope_md: normalizeOptionalText(input.scopeMd) ?? null,
        warranty_start_on: input.warrantyStartOn,
        warranty_end_on: input.warrantyEndOn,
        sla_response_hours: input.slaResponseHours,
        sla_resolution_hours: input.slaResolutionHours ?? null,
        retention_amount: retentionNormalized,
        retention_currency: retentionCurrency,
        retention_release_due_on: retentionReleaseDueOn,
        retention_status: retentionStatus,
        retention_milestone_id: input.retentionMilestoneId ?? null,
        handover_pack_id: input.handoverPackId ?? null,
        maintenance_cadence: input.maintenanceCadence,
        maintenance_next_due_on: maintenanceNextDueOn,
        maintenance_playbook_id: input.maintenancePlaybookId ?? null,
        status: 'active',
        note: normalizeOptionalText(input.note) ?? null,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(WARRANTY_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawWarrantyRow;

    ctx.audit({
      projectId: project.id,
      warrantyId: inserted.id,
      code: inserted.code,
      warrantyStartOn: toDateString(inserted.warranty_start_on),
      warrantyEndOn: toDateString(inserted.warranty_end_on),
      retentionStatus: inserted.retention_status,
      title: auditValue(WARRANTY_COLS, 'title', inserted.title),
    });
    await ctx.activity('projects.project', project.id, 'projects.warranty.created', `Tạo phiếu bảo hành ${inserted.code}`);

    return { warranty: hydrateWarranty(inserted, 0, true) };
  },
});

export const projectWarrantyUpdate = defineCommand({
  name: 'projects.warranty.update',
  input: zProjectWarrantyUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_warranty', [
      'title',
      'scope_md',
      'warranty_start_on',
      'warranty_end_on',
      'sla_response_hours',
      'sla_resolution_hours',
      'retention_amount',
      'retention_currency',
      'retention_release_due_on',
      'retention_status',
      'retention_milestone_id',
      'handover_pack_id',
      'maintenance_cadence',
      'maintenance_next_due_on',
      'maintenance_playbook_id',
      'status',
      'note',
      'updated_at',
    ]),
    // Voiding a warranty clears warranty-derived sla_due_at on its snags so Today SLA-breach alerts stop firing.
    tableWrite(TABLES, 'ludy_projects', 'project_snag', ['sla_due_at', 'updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectWarrantyMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);
    assertCanManage(ctx, project, userId);
    await lockProjectWarrantyAdvisory(ctx.trx, ctx.orgId, input.warrantyId, 'exclusive');

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_warranty')
      .select(WARRANTY_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.warrantyId)
      .forUpdate()
      .executeTakeFirst()) as RawWarrantyRow | undefined;
    if (!existing) throw warrantyNotFound();
    if (existing.status === 'voided') {
      throw new DomainError('PROJECT_WARRANTY_VOIDED', 409, 'Phiếu bảo hành đã bị hủy nên không thể chỉnh sửa');
    }

    const nextStartOn = input.warrantyStartOn ?? toDateString(existing.warranty_start_on);
    const nextEndOn = input.warrantyEndOn ?? toDateString(existing.warranty_end_on);
    if (nextEndOn < nextStartOn) {
      throw new DomainError(
        'PROJECT_WARRANTY_INVALID_DATES',
        422,
        'Ngày kết thúc bảo hành phải lớn hơn hoặc bằng ngày bắt đầu bảo hành',
      );
    }

    const proposalBlocking = await isLinkedRetentionProposalBlocking(
      ctx,
      existing.retention_finance_proposal_id,
    );
    const retentionLocked =
      existing.retention_status === 'release_proposed' ||
      existing.retention_status === 'released' ||
      existing.retention_status === 'forfeited' ||
      proposalBlocking;

    if (
      input.status === 'voided' &&
      (existing.retention_status === 'release_proposed' ||
        existing.retention_status === 'released' ||
        proposalBlocking)
    ) {
      throw new DomainError(
        'PROJECT_WARRANTY_RETENTION_LOCKED',
        409,
        'Không thể hủy phiếu bảo hành đang có đề xuất hoặc đã giải tỏa tiền giữ lại',
      );
    }

    let nextRetentionAmount = existing.retention_amount;
    let nextRetentionCurrency = existing.retention_currency;
    let nextRetentionStatus = existing.retention_status;
    let nextRetentionDue =
      input.retentionReleaseDueOn !== undefined
        ? input.retentionReleaseDueOn
        : existing.retention_release_due_on !== null
          ? toDateString(existing.retention_release_due_on)
          : null;

    if (input.retentionAmount !== undefined) {
      const normalized = normalizeMoney4(input.retentionAmount);
      if (retentionLocked && !money(normalized).eq(money(existing.retention_amount))) {
        throw new DomainError(
          'PROJECT_WARRANTY_RETENTION_LOCKED',
          409,
          'Khoản giữ lại bảo hành đang đề xuất giải tỏa hoặc đã tất toán nên không thể sửa số tiền',
        );
      }
      nextRetentionAmount = normalized;
      if (money(normalized).isZero()) {
        nextRetentionStatus = 'none';
        nextRetentionDue = null;
      } else if (existing.retention_status === 'none') {
        nextRetentionStatus = 'held';
        nextRetentionDue = nextRetentionDue ?? nextEndOn;
      }
    }

    if (input.retentionCurrency !== undefined && input.retentionCurrency !== existing.retention_currency) {
      if (retentionLocked) {
        throw new DomainError(
          'PROJECT_WARRANTY_RETENTION_LOCKED',
          409,
          'Khoản giữ lại bảo hành đang đề xuất giải tỏa hoặc đã tất toán nên không thể đổi tiền tệ',
        );
      }
      nextRetentionCurrency = input.retentionCurrency;
    }

    if (input.retentionMilestoneId !== undefined && input.retentionMilestoneId !== null) {
      await assertProjectMilestoneBelongs(ctx.trx, ctx.orgId, project.id, input.retentionMilestoneId);
    }
    if (input.handoverPackId !== undefined && input.handoverPackId !== null) {
      await assertProjectHandoverPackBelongs(ctx.trx, ctx.orgId, project.id, input.handoverPackId);
    }
    if (input.maintenancePlaybookId !== undefined && input.maintenancePlaybookId !== null) {
      await assertSopPlaybookUsable(ctx.trx, ctx.orgId, project.id, input.maintenancePlaybookId);
    }

    const nextMaintenanceCadence = input.maintenanceCadence ?? existing.maintenance_cadence;
    let nextMaintenanceDueOn =
      input.maintenanceNextDueOn !== undefined
        ? input.maintenanceNextDueOn
        : existing.maintenance_next_due_on !== null
          ? toDateString(existing.maintenance_next_due_on)
          : null;
    if (input.maintenanceCadence !== undefined && input.maintenanceNextDueOn === undefined) {
      if (nextMaintenanceCadence === 'none') {
        nextMaintenanceDueOn = null;
      } else if (existing.maintenance_cadence === 'none' && nextMaintenanceDueOn === null) {
        nextMaintenanceDueOn = advanceMaintenanceDate(nextStartOn, nextMaintenanceCadence);
      }
    }

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_warranty')
      .set({
        ...(input.title !== undefined ? { title: input.title.trim() } : {}),
        ...(input.scopeMd !== undefined ? { scope_md: normalizeOptionalText(input.scopeMd) ?? null } : {}),
        warranty_start_on: nextStartOn,
        warranty_end_on: nextEndOn,
        ...(input.slaResponseHours !== undefined ? { sla_response_hours: input.slaResponseHours } : {}),
        ...(input.slaResolutionHours !== undefined ? { sla_resolution_hours: input.slaResolutionHours } : {}),
        retention_amount: nextRetentionAmount,
        retention_currency: nextRetentionCurrency,
        retention_release_due_on: nextRetentionDue,
        retention_status: nextRetentionStatus,
        ...(input.retentionMilestoneId !== undefined ? { retention_milestone_id: input.retentionMilestoneId } : {}),
        ...(input.handoverPackId !== undefined ? { handover_pack_id: input.handoverPackId } : {}),
        maintenance_cadence: nextMaintenanceCadence,
        maintenance_next_due_on: nextMaintenanceDueOn,
        ...(input.maintenancePlaybookId !== undefined ? { maintenance_playbook_id: input.maintenancePlaybookId } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.note !== undefined ? { note: normalizeOptionalText(input.note) ?? null } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(WARRANTY_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawWarrantyRow;

    if (input.status === 'voided') {
      await ctx.trx
        .updateTable('ludy_projects.project_snag')
        .set({
          sla_due_at: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('warranty_id', '=', existing.id)
        .execute();
    }

    const snagCounts = await loadOpenSnagCountByWarranty(ctx.trx, ctx.orgId, project.id);

    ctx.audit({
      projectId: project.id,
      warrantyId: updated.id,
      code: updated.code,
      status: updated.status,
      retentionStatus: updated.retention_status,
      title: auditValue(WARRANTY_COLS, 'title', updated.title),
    });

    return { warranty: hydrateWarranty(updated, snagCounts.get(updated.id) ?? 0, true) };
  },
});

export const projectWarrantyDelete = defineCommand({
  name: 'projects.warranty.delete',
  input: zProjectWarrantyDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_warranty', ['org_id', 'project_id', 'id']),
    // Clearing warranty linkage on snags also clears warranty-derived sla_due_at before DELETE.
    tableWrite(TABLES, 'ludy_projects', 'project_snag', ['warranty_id', 'sla_due_at', 'updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectWarrantyDeleteResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);
    assertCanManage(ctx, project, userId);
    await lockProjectWarrantyAdvisory(ctx.trx, ctx.orgId, input.warrantyId, 'exclusive');

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_warranty')
      .select(['id', 'code', 'retention_status', 'retention_finance_proposal_id'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.warrantyId)
      .forUpdate()
      .executeTakeFirst()) as
      | {
          id: string;
          code: string;
          retention_status: ProjectWarrantyRetentionStatus;
          retention_finance_proposal_id: string | null;
        }
      | undefined;
    if (!existing) throw warrantyNotFound();

    const proposalBlocking = await isLinkedRetentionProposalBlocking(
      ctx,
      existing.retention_finance_proposal_id,
    );
    if (
      existing.retention_status === 'release_proposed' ||
      existing.retention_status === 'released' ||
      proposalBlocking
    ) {
      throw new DomainError(
        'PROJECT_WARRANTY_RETENTION_LOCKED',
        409,
        'Không thể xóa phiếu bảo hành đã gửi đề xuất hoặc đã giải tỏa tiền giữ lại',
      );
    }

    await ctx.trx
      .updateTable('ludy_projects.project_snag')
      .set({
        warranty_id: null,
        sla_due_at: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('warranty_id', '=', existing.id)
      .execute();

    await ctx.trx
      .deleteFrom('ludy_projects.project_warranty')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      projectId: project.id,
      warrantyId: existing.id,
      code: existing.code,
    });

    return { deleted: true, warrantyId: existing.id };
  },
});

// Calls kernel.proposal.request via ctx.run (which has no writes declaration), so omits writes here.
export const projectWarrantyRequestRetentionRelease = defineCommand({
  name: 'projects.warranty.request_retention_release',
  input: zProjectWarrantyRequestRetentionReleaseInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectWarrantyRequestRetentionReleaseResult> => {
    const userId = userOf(ctx.actor);
    if (!(await isFinanceActive(ctx))) {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Tài chính chưa được bật cho công ty này', {
        module: 'finance',
      });
    }

    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);
    assertCanManage(ctx, project, userId);
    await lockProjectWarrantyAdvisory(ctx.trx, ctx.orgId, input.warrantyId, 'exclusive');

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_warranty')
      .select(WARRANTY_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.warrantyId)
      .forUpdate()
      .executeTakeFirst()) as RawWarrantyRow | undefined;
    if (!existing) throw warrantyNotFound();

    if (existing.status === 'voided') {
      throw new DomainError('PROJECT_WARRANTY_VOIDED', 409, 'Không thể đề xuất giải tỏa tiền giữ lại cho phiếu bảo hành đã hủy');
    }

    if (money(existing.retention_amount).lessThanOrEqualTo(0) || existing.retention_status === 'none') {
      throw new DomainError(
        'PROJECT_WARRANTY_NO_RETENTION',
        422,
        'Phiếu bảo hành không có khoản tiền giữ lại để giải tỏa',
      );
    }

    if (existing.retention_status === 'released' || existing.retention_status === 'forfeited') {
      throw new DomainError(
        'PROJECT_WARRANTY_RETENTION_LOCKED',
        409,
        'Khoản giữ lại bảo hành này đã được tất toán',
      );
    }

    if (await isLinkedRetentionProposalBlocking(ctx, existing.retention_finance_proposal_id)) {
      throw new DomainError(
        'PROJECT_WARRANTY_RETENTION_ALREADY_PROPOSED',
        409,
        'Khoản giữ lại bảo hành này đã có đề xuất giải tỏa đang chờ duyệt hoặc đã thực thi',
      );
    }

    const tenantLocale = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select('base_currency')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirstOrThrow();
    if (tenantLocale.base_currency !== 'VND') {
      throw new DomainError(
        'PROJECT_WARRANTY_FINANCE_REQUIRES_VND',
        422,
        'Đề xuất giải tỏa tiền giữ lại sang Tài chính hiện chỉ hỗ trợ tổ chức dùng đồng tiền cơ sở VND',
      );
    }

    const { vndAmount, appliedRate, originalAmount } = convertRetentionToWholeVnd(
      existing.retention_amount,
      existing.retention_currency,
      input.exchangeRate,
    );

    const resolvedPartyId = input.partyId !== undefined ? input.partyId : project.client_party_id;
    if (resolvedPartyId) {
      await assertClientPartyExists(ctx.trx, ctx.orgId, resolvedPartyId);
    }

    const debitAccount = input.debitAccount ?? '1121';
    const creditAccount = input.creditAccount ?? (resolvedPartyId ? '131' : '1388');
    if (debitAccount === creditAccount) {
      throw new DomainError(
        'PROJECT_WARRANTY_INVALID_ACCOUNTS',
        422,
        'Tài khoản Nợ và tài khoản Có không được trùng nhau',
      );
    }
    if (creditAccount.startsWith('131') && !resolvedPartyId) {
      throw new DomainError(
        'PROJECT_WARRANTY_CLIENT_PARTY_REQUIRED',
        422,
        'Hạch toán Có tài khoản 131 bắt buộc chọn đối tác khách hàng',
      );
    }

    const voucherDate = input.voucherDate ?? vietnamToday(ctx.now);
    const fxNote =
      existing.retention_currency !== 'VND' && appliedRate !== null
        ? ` [FX ${originalAmount} ${existing.retention_currency} x ${appliedRate}]`
        : '';
    const baseDescription =
      normalizeOptionalText(input.description) ??
      `Giải tỏa tiền giữ lại bảo hành ${existing.code} (${project.name}): ${existing.title}`;
    const maxBaseLen = Math.max(0, 300 - fxNote.length);
    const description = fxNote
      ? `${sliceUtf16Safe(baseDescription, maxBaseLen)}${fxNote}`.slice(0, 300)
      : sliceUtf16Safe(baseDescription, 300);

    const proposalRes = await ctx.run<{ proposalId: string }>('kernel.proposal.request', {
      command: JOURNAL_VOUCHER_COMMAND,
      input: {
        date: voucherDate,
        description,
        lines: [
          { account: debitAccount, debit: vndAmount, credit: '0', memo: description },
          {
            account: creditAccount,
            ...(resolvedPartyId ? { partyId: resolvedPartyId } : {}),
            debit: '0',
            credit: vndAmount,
            memo: description,
          },
        ],
        ...(input.legalEntityId ? { legalEntityId: input.legalEntityId } : {}),
      },
    });

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_warranty')
      .set({
        retention_status: 'release_proposed',
        retention_finance_proposal_id: proposalRes.proposalId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(WARRANTY_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawWarrantyRow;

    const snagCounts = await loadOpenSnagCountByWarranty(ctx.trx, ctx.orgId, project.id);

    ctx.audit({
      projectId: project.id,
      warrantyId: updated.id,
      code: updated.code,
      proposalId: proposalRes.proposalId,
      vndAmount,
      ...(appliedRate !== null ? { appliedExchangeRate: appliedRate } : {}),
    });
    await ctx.emit('projects.warranty.retention_release_proposed', {
      projectId: project.id,
      warrantyId: updated.id,
      proposalId: proposalRes.proposalId,
      vndAmount,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.warranty.retention_release_proposed',
      `Gửi đề xuất Tài chính giải tỏa tiền giữ lại bảo hành ${updated.code}`,
    );

    return {
      warranty: hydrateWarranty(updated, snagCounts.get(updated.id) ?? 0, true),
      proposalId: proposalRes.proposalId,
      voucherCommand: JOURNAL_VOUCHER_COMMAND,
      vndAmount,
      exchangeRate: appliedRate,
    };
  },
});

export const projectWarrantyMarkRetentionStatus = defineCommand({
  name: 'projects.warranty.mark_retention_status',
  input: zProjectWarrantyMarkRetentionStatusInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_warranty', [
      'retention_status',
      'retention_released_at',
      'retention_finance_proposal_id',
      'note',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectWarrantyMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);
    assertCanManage(ctx, project, userId);
    await lockProjectWarrantyAdvisory(ctx.trx, ctx.orgId, input.warrantyId, 'exclusive');

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_warranty')
      .select(WARRANTY_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.warrantyId)
      .forUpdate()
      .executeTakeFirst()) as RawWarrantyRow | undefined;
    if (!existing) throw warrantyNotFound();

    if (existing.status === 'voided') {
      throw new DomainError('PROJECT_WARRANTY_VOIDED', 409, 'Không thể cập nhật trạng thái giữ lại cho phiếu bảo hành đã hủy');
    }

    if (money(existing.retention_amount).lessThanOrEqualTo(0) || existing.retention_status === 'none') {
      throw new DomainError(
        'PROJECT_WARRANTY_NO_RETENTION',
        422,
        'Phiếu bảo hành không có khoản tiền giữ lại',
      );
    }

    if (existing.retention_status === 'forfeited') {
      throw new DomainError(
        'PROJECT_WARRANTY_RETENTION_LOCKED',
        409,
        'Khoản giữ lại bảo hành này đã bị khấu trừ nên không thể thay đổi trạng thái',
      );
    }

    if (existing.retention_status === 'released') {
      const canReopenReversed =
        input.retentionStatus === 'held' &&
        existing.retention_finance_proposal_id !== null &&
        !(await isLinkedRetentionProposalBlocking(ctx, existing.retention_finance_proposal_id));
      if (!canReopenReversed) {
        throw new DomainError(
          'PROJECT_WARRANTY_RETENTION_LOCKED',
          409,
          'Khoản giữ lại bảo hành này đã được tất toán nên không thể thay đổi trạng thái',
        );
      }
    }

    let clearProposalLink = false;
    if (existing.retention_finance_proposal_id === null) {
      if (input.retentionStatus === 'released' && (await isFinanceActive(ctx))) {
        throw new DomainError(
          'PROJECT_WARRANTY_RETENTION_PROPOSAL_REQUIRED',
          409,
          'Cần gửi và duyệt đề xuất giải tỏa tiền giữ lại sang Tài chính trước khi đánh dấu đã giải tỏa',
        );
      }
    } else {
      if (input.retentionStatus === 'released') {
        const latest = await loadLatestProposal(ctx.trx, ctx.orgId, existing.retention_finance_proposal_id);
        let voided = false;
        if (latest !== null && latest.status === 'executed' && (await isFinanceActive(ctx))) {
          try {
            const lookup = await ctx.query<string[]>('finance.documents.voided_proposals', {
              proposalIds: [latest.id],
            });
            voided =
              lookup.status === 'ok' &&
              lookup.value.some((id) => id.toLowerCase() === latest.id.toLowerCase());
          } catch (err) {
            if (!(err instanceof DomainError) || (err.status !== 404 && err.status !== 403)) {
              throw err;
            }
          }
        }
        if (latest === null || latest.status !== 'executed' || voided) {
          throw new DomainError(
            'PROJECT_WARRANTY_RETENTION_ALREADY_PROPOSED',
            409,
            'Đề xuất Tài chính giải tỏa tiền bảo hành chưa được duyệt và thực thi nên chưa thể đánh dấu đã giải tỏa',
          );
        }
      } else if (input.retentionStatus === 'held' || input.retentionStatus === 'forfeited') {
        if (await isLinkedRetentionProposalBlocking(ctx, existing.retention_finance_proposal_id)) {
          throw new DomainError(
            'PROJECT_WARRANTY_RETENTION_ALREADY_PROPOSED',
            409,
            'Khoản giữ lại đang có đề xuất Tài chính chờ duyệt hoặc đã thực thi; cần hủy hoặc từ chối đề xuất trước khi đổi trạng thái',
          );
        }
        if (input.retentionStatus === 'held') {
          clearProposalLink = true;
        }
      }
    }

    const nextReleasedAt =
      input.retentionStatus === 'released'
        ? input.releasedAt
          ? new Date(input.releasedAt)
          : ctx.now
        : null;

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_warranty')
      .set({
        retention_status: input.retentionStatus,
        retention_released_at: nextReleasedAt,
        ...(clearProposalLink ? { retention_finance_proposal_id: null } : {}),
        ...(input.note !== undefined ? { note: normalizeOptionalText(input.note) ?? null } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(WARRANTY_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawWarrantyRow;

    const snagCounts = await loadOpenSnagCountByWarranty(ctx.trx, ctx.orgId, project.id);

    ctx.audit({
      projectId: project.id,
      warrantyId: updated.id,
      code: updated.code,
      fromRetentionStatus: existing.retention_status,
      toRetentionStatus: updated.retention_status,
    });

    return { warranty: hydrateWarranty(updated, snagCounts.get(updated.id) ?? 0, true) };
  },
});

// Calls projects.sop_playbook.run_now or projects.task.create via ctx.run so omits writes here.
export const projectWarrantySpawnMaintenanceTask = defineCommand({
  name: 'projects.warranty.spawn_maintenance_task',
  input: zProjectWarrantySpawnMaintenanceTaskInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectWarrantySpawnMaintenanceTaskResult> => {
    const userId = userOf(ctx.actor);
    // Canonical lock order (position/playbook -> project -> warranty): read unlocked before nested
    // projects.sop_playbook.run_now or projects.task.create, then lock project -> warranty and re-verify
    // invariants after nested execution so any failed re-check rolls back atomically.
    const initialProject = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertNotArchived(initialProject);
    assertCanManage(ctx, initialProject, userId);

    const initialWarranty = (await ctx.trx
      .selectFrom('ludy_projects.project_warranty')
      .select(WARRANTY_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', initialProject.id)
      .where('id', '=', input.warrantyId)
      .executeTakeFirst()) as RawWarrantyRow | undefined;
    if (!initialWarranty) throw warrantyNotFound();

    if (initialWarranty.status === 'voided' || initialWarranty.status === 'closed') {
      throw new DomainError(
        'PROJECT_WARRANTY_CLOSED',
        409,
        'Không thể tạo lịch bảo trì định kỳ cho phiếu bảo hành đã đóng hoặc bị hủy',
      );
    }

    const initialNextDue =
      initialWarranty.maintenance_next_due_on !== null
        ? toDateString(initialWarranty.maintenance_next_due_on)
        : null;
    const baseDateOn = input.dueOn ?? initialNextDue ?? vietnamToday(ctx.now);

    let spawnedMode: 'playbook' | 'task' = 'task';
    let taskId: string | null = null;
    let playbookRunId: string | null = null;

    if (input.runPlaybook && initialWarranty.maintenance_playbook_id !== null) {
      await assertSopPlaybookUsable(ctx.trx, ctx.orgId, initialProject.id, initialWarranty.maintenance_playbook_id);
      const runKey = `warranty:${initialWarranty.id}:${baseDateOn}`.slice(0, 80);
      const milestoneName = sliceUtf16Safe(`Bảo trì ${initialWarranty.code} (${baseDateOn})`, 120);
      const playbookRes = await ctx.run<SopPlaybookRunNowResult>('projects.sop_playbook.run_now', {
        playbookId: initialWarranty.maintenance_playbook_id,
        runKey,
        baseDateOn,
        milestoneName,
        targetProjectId: initialProject.id,
      });
      if (playbookRes.targetProjectId !== initialProject.id) {
        throw new DomainError(
          'PROJECT_SOP_PLAYBOOK_RUN_CONFLICT',
          409,
          'Lần chạy quy trình bảo trì đã thuộc về một dự án khác',
        );
      }
      const persistedRun = await ctx.trx
        .selectFrom('ludy_projects.sop_playbook_run')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('playbook_id', '=', initialWarranty.maintenance_playbook_id)
        .where('run_key', '=', runKey)
        .executeTakeFirst();
      spawnedMode = 'playbook';
      playbookRunId = persistedRun?.id ?? null;
      taskId = playbookRes.taskIds[0] ?? null;
    } else {
      const taskTitle = sliceUtf16Safe(
        input.title ?? `[Bảo trì định kỳ ${initialWarranty.code}] ${initialWarranty.title} (${baseDateOn})`,
        300,
      );
      const desc =
        input.description !== undefined
          ? normalizeOptionalText(input.description)
          : initialWarranty.scope_md
            ? sliceUtf16Safe(`Bảo trì định kỳ theo phiếu bảo hành ${initialWarranty.code}:\n\n${initialWarranty.scope_md}`, 10000)
            : `Bảo trì định kỳ theo phiếu bảo hành ${initialWarranty.code}`;
      const taskRes = await ctx.run<{ projectId: string; taskId: string }>('projects.task.create', {
        projectId: initialProject.id,
        title: taskTitle,
        ...(desc ? { description: desc } : {}),
        assigneePositionId: input.assigneePositionId ?? null,
        due: `${baseDateOn}T10:00:00.000Z`,
        priority: 'medium',
      });
      spawnedMode = 'task';
      taskId = taskRes.taskId;
    }

    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);
    assertCanManage(ctx, project, userId);
    await lockProjectWarrantyAdvisory(ctx.trx, ctx.orgId, input.warrantyId, 'exclusive');

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_warranty')
      .select(WARRANTY_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.warrantyId)
      .forUpdate()
      .executeTakeFirst()) as RawWarrantyRow | undefined;
    if (!existing) throw warrantyNotFound();
    if (existing.status === 'voided' || existing.status === 'closed') {
      throw new DomainError(
        'PROJECT_WARRANTY_CLOSED',
        409,
        'Không thể tạo lịch bảo trì định kỳ cho phiếu bảo hành đã đóng hoặc bị hủy',
      );
    }

    const currentNextDue =
      existing.maintenance_next_due_on !== null ? toDateString(existing.maintenance_next_due_on) : null;
    if (currentNextDue !== initialNextDue) {
      throw new DomainError(
        'PROJECT_WARRANTY_CONFLICT',
        409,
        'Lịch bảo trì định kỳ của phiếu bảo hành vừa được cập nhật đồng thời, vui lòng thử lại',
      );
    }

    let nextDue: string | null;
    if (existing.maintenance_cadence !== 'none') {
      const advanced = advanceMaintenanceDate(baseDateOn, existing.maintenance_cadence);
      nextDue =
        advanced !== null && currentNextDue !== null && advanced < currentNextDue
          ? currentNextDue
          : (advanced ?? currentNextDue);
    } else {
      nextDue = currentNextDue;
    }

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_warranty')
      .set({
        maintenance_next_due_on: nextDue,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning(WARRANTY_SELECT_COLS)
      .executeTakeFirstOrThrow()) as RawWarrantyRow;

    const snagCounts = await loadOpenSnagCountByWarranty(ctx.trx, ctx.orgId, project.id);

    ctx.audit({
      projectId: project.id,
      warrantyId: updated.id,
      code: updated.code,
      spawnedMode,
      taskId,
      playbookRunId,
      nextMaintenanceDueOn: nextDue,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.warranty.maintenance_spawned',
      `Tạo đợt bảo trì định kỳ cho ${updated.code}`,
    );

    return {
      warranty: hydrateWarranty(updated, snagCounts.get(updated.id) ?? 0, true),
      spawnedMode,
      taskId,
      playbookRunId,
      nextMaintenanceDueOn: nextDue,
    };
  },
});

export const projectSnagCommands = [
  projectSnagCreate,
  projectSnagUpdate,
  projectSnagTransition,
  projectSnagDelete,
  projectSnagLinkTask,
  projectSnagDispatchWorkOrder,
] as const;

export const projectSnagQueries = [projectSnagList, projectSnagGet] as const;

export const projectWarrantyCommands = [
  projectWarrantyCreate,
  projectWarrantyUpdate,
  projectWarrantyDelete,
  projectWarrantyRequestRetentionRelease,
  projectWarrantyMarkRetentionStatus,
  projectWarrantySpawnMaintenanceTask,
] as const;

export const projectWarrantyQueries = [projectWarrantyList, projectWarrantySummary] as const;
