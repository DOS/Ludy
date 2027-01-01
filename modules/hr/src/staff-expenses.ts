// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 39B S39B-1 (#10650, docs/plan/payroll.md section 39):
// Non-trip staff daily operating expenses and branch petty-cash policies,
// self-service claim CRUD + cross-table duplicate check + sandboxed OCR hooks,
// and branch-scoped review queue with strict salary isolation and anti-self-approval.
import { sql } from 'kysely';
import {
  HR_ERASED_NAME,
  HR_STAFF_EXPENSE_CATEGORY_VALUES,
  HR_STAFF_EXPENSE_DEFAULT_BRANCH_CAP_VND,
  HR_STAFF_EXPENSE_DEFAULT_VAT_THRESHOLD_VND,
  HR_STAFF_EXPENSE_DUPLICATE_REASONS,
  VOUCHER_COMMAND,
  tableWrite,
  vietnamToday,
  zHrSelfStaffExpenseDuplicateCheck,
  zHrSelfStaffExpenseList,
  zHrSelfStaffExpenseSubmit,
  zHrSelfStaffExpenseUpdateDraft,
  zHrStaffExpenseApprove,
  zHrStaffExpenseBriefAiStatusAsk,
  zHrStaffExpenseBriefAsk,
  zHrStaffExpenseBriefAuditInput,
  zHrStaffExpenseList,
  zHrStaffExpenseOcrAuditInput,
  zHrStaffExpenseOcrAuthorizeInput,
  zHrStaffExpensePolicyList,
  zHrStaffExpensePolicyRef,
  zHrStaffExpensePolicyUpsert,
  zHrStaffExpenseRef,
  zHrStaffExpenseReject,
  zHrStaffExpenseSettlePayroll,
  zHrStaffExpenseSettleVoucher,
  type HrReceiptAttachmentMeta,
  type HrReceiptOcrAllowedMime,
  type HrSelfStaffExpenseDuplicateCheckResult,
  type HrSelfStaffExpenseListResult,
  type HrStaffExpenseActionResult,
  type HrStaffExpenseCategoryValue,
  type HrStaffExpenseDuplicateReason,
  type HrStaffExpenseListResult,
  type HrStaffExpenseOcrAuthorizeResult,
  type HrStaffExpensePolicyActionResult,
  type HrStaffExpensePolicyListResult,
  type HrStaffExpensePolicyView,
  type HrStaffExpenseSettlePayrollResult,
  type HrStaffExpenseSettleVoucherResult,
  type HrStaffExpenseSettlementModeValue,
  type HrStaffExpenseStatusValue,
  type HrStaffExpenseTotals,
  type HrStaffExpenseView,
  type HrStaffExpenseVoucherType,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import {
  MANAGERS,
  assertLegalEntityAllowed,
  legalEntityScopeSql,
  lockEmployeeErasure,
  resolveEntity,
  resolveWorkLocation,
  userOf,
} from './employees.ts';
import { STAFF_ROLES, resolveSelfEmployee, selfNotLinked } from './leave-requests.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso } from './payroll-dates.ts';
import {
  LINE_UPDATE_COLUMNS,
  lockOvertimeRun,
  peopleOf,
  syncEmployeeDraftPayrollStage6b,
} from './payroll-run.ts';
import {
  assertDraftOrNoPayrollRun,
  assertStage6bNotSelfApprover,
  isSoleOwnerOrg,
  isoTimestamp,
  loadActiveEmployeeStatus,
  loadDepartmentNameMap,
  normalizeStage6bMoney,
  requireStage6bRole,
} from './stage6b-shared.ts';
import { loadManagedLocationSet, loadWorkLocationLabels } from './work-locations.ts';

type Trx = QueryContext['trx'];

const ZERO_UUID = '00000000-0000-0000-0000-000000000000';

const claimNotFound = () =>
  new DomainError('HR_STAFF_EXPENSE_NOT_FOUND', 404, 'Không tìm thấy khoản đề nghị hoàn ứng chi phí này');

const invalidClaimState = (msg: string) =>
  new DomainError('HR_STAFF_EXPENSE_INVALID_STATE', 409, msg);

const policyNotFound = () =>
  new DomainError('HR_STAFF_EXPENSE_POLICY_NOT_FOUND', 404, 'Không tìm thấy chính sách hạn mức chi phí này');

const receiptRequired = () =>
  new DomainError(
    'HR_STAFF_EXPENSE_RECEIPT_REQUIRED',
    422,
    'Chính sách hiện tại yêu cầu đính kèm hóa đơn hoặc biên lai trước khi gửi duyệt',
  );

const exceedsBranchCap = (capVnd: string) =>
  new DomainError(
    'HR_STAFF_EXPENSE_EXCEEDS_BRANCH_CAP',
    403,
    `Khoản chi vượt hạn mức duyệt của quản lý chi nhánh (${capVnd} VND), cần chuyển chủ doanh nghiệp hoặc quản trị viên duyệt`,
  );

const branchForbidden = () =>
  new DomainError(
    'HR_STAFF_EXPENSE_BRANCH_FORBIDDEN',
    403,
    'Quản lý chi nhánh chỉ được xem và duyệt khoản chi thuộc chi nhánh mình phụ trách',
  );

const reviewQueueForbidden = () =>
  new DomainError(
    'FORBIDDEN',
    403,
    'Chỉ chủ doanh nghiệp, quản trị viên hoặc quản lý chi nhánh mới được truy cập hàng đợi duyệt chi phí',
  );

const employeeInactive = () =>
  new DomainError(
    'HR_STAFF_EXPENSE_EMPLOYEE_INACTIVE',
    409,
    'Nhân viên đã nghỉ việc hoặc đã bị xóa dữ liệu cá nhân nên không thể gửi hoặc duyệt hoàn ứng',
  );

const alreadySettled = () =>
  new DomainError(
    'HR_STAFF_EXPENSE_ALREADY_SETTLED',
    409,
    'Khoản đề nghị hoàn ứng này đã được quyết toán trước đó nên không thể quyết toán lại',
  );

const financeUnavailable = (reason?: string) =>
  new DomainError(
    'HR_STAFF_EXPENSE_FINANCE_UNAVAILABLE',
    409,
    'Ứng dụng Tài chính đang tắt hoặc chưa sẵn sàng; không thể tạo đề xuất phiếu chi hoàn ứng',
    reason ? { reason } : undefined,
  );

export const STAFF_EXPENSE_SOFT_CAP_WARNING_PCT = 80;

export const STAFF_EXPENSE_CATEGORY_VI_LABELS: Record<HrStaffExpenseCategoryValue, string> = {
  transport_grab: 'Đi lại / Grab',
  delivery_courier: 'Giao hàng / chuyển phát',
  stationery_supplies: 'Văn phòng phẩm / vật tư',
  client_hospitality: 'Tiếp khách',
  branch_petty_cash: 'Quỹ lặt vặt chi nhánh',
  utilities_other: 'Tiện ích / chi phí khác',
};

export const STAFF_EXPENSE_CATEGORY_EN_LABELS: Record<HrStaffExpenseCategoryValue, string> = {
  transport_grab: 'Transport / Grab',
  delivery_courier: 'Delivery / courier',
  stationery_supplies: 'Stationery / supplies',
  client_hospitality: 'Client hospitality',
  branch_petty_cash: 'Branch petty cash',
  utilities_other: 'Utilities / other',
};

export interface RawPolicyRow {
  id: string;
  legal_entity_id: string;
  work_location_id: string | null;
  category: HrStaffExpenseCategoryValue;
  monthly_soft_cap_vnd: string | null;
  branch_manager_max_approve_vnd: string | null;
  vat_invoice_threshold_vnd: string;
  require_receipt: boolean;
  active: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface RawClaimRow {
  id: string;
  legal_entity_id: string;
  employee_id: string;
  employee_name: string | null;
  employee_erased_at: Date | string | null;
  department_id: string | null;
  work_location_id: string | null;
  category: HrStaffExpenseCategoryValue;
  expense_on: Date | string;
  amount: string;
  vendor_name: string | null;
  invoice_number: string | null;
  has_vat_invoice: boolean;
  description: string | null;
  receipt_filename: string | null;
  receipt_mime_type: HrReceiptOcrAllowedMime | null;
  receipt_size_bytes: number | null;
  receipt_sha256: string | null;
  ocr_suggested: boolean;
  status: HrStaffExpenseStatusValue;
  settlement_mode: HrStaffExpenseSettlementModeValue | null;
  settlement_month: string | null;
  payroll_run_id: string | null;
  finance_proposal_id: string | null;
  settled_at: Date | string | null;
  reviewed_by: string | null;
  reviewed_at: Date | string | null;
  decision_note: string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface EffectiveStaffExpensePolicy {
  monthlySoftCapVnd: string | null;
  branchManagerMaxApproveVnd: string;
  vatInvoiceThresholdVnd: string;
  requireReceipt: boolean;
}

interface DuplicateCandidate {
  id: string;
  status: HrStaffExpenseStatusValue;
  vendorName: string | null;
  invoiceNumber: string | null;
  amount: string;
  expenseOn: Date | string;
  receiptSha256: string | null;
}

export interface DuplicateInfo {
  duplicateWarning: boolean;
  duplicateMatchCount: number;
  duplicateReasons: HrStaffExpenseDuplicateReason[];
}

const NO_DUPLICATE_INFO: DuplicateInfo = {
  duplicateWarning: false,
  duplicateMatchCount: 0,
  duplicateReasons: [],
};

function normalizeLookupText(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function isUnrejectedStatus(status: HrStaffExpenseStatusValue): boolean {
  return status === 'draft' || status === 'submitted' || status === 'approved';
}

function buildReceiptMeta(row: RawClaimRow): HrReceiptAttachmentMeta | null {
  if (
    row.receipt_filename === null ||
    row.receipt_mime_type === null ||
    row.receipt_size_bytes === null ||
    row.receipt_sha256 === null
  ) {
    return null;
  }
  return {
    filename: row.receipt_filename,
    mimeType: row.receipt_mime_type,
    sizeBytes: row.receipt_size_bytes,
    sha256: row.receipt_sha256,
  };
}

function computeTotals(items: ReadonlyArray<{ status: HrStaffExpenseStatusValue; amount: string }>): HrStaffExpenseTotals {
  let draft = money('0');
  let submitted = money('0');
  let approved = money('0');
  let rejected = money('0');

  for (const item of items) {
    const amt = money(item.amount);
    if (item.status === 'draft') draft = draft.plus(amt);
    else if (item.status === 'submitted') submitted = submitted.plus(amt);
    else if (item.status === 'approved') approved = approved.plus(amt);
    else if (item.status === 'rejected') rejected = rejected.plus(amt);
  }

  return {
    draftTotal: normalizeStage6bMoney(draft.toFixed()),
    submittedTotal: normalizeStage6bMoney(submitted.toFixed()),
    approvedTotal: normalizeStage6bMoney(approved.toFixed()),
    rejectedTotal: normalizeStage6bMoney(rejected.toFixed()),
  };
}

function defaultPolicyView(
  legalEntityId: string,
  category: HrStaffExpenseCategoryValue,
): HrStaffExpensePolicyView {
  return {
    id: null,
    legalEntityId,
    workLocationId: null,
    workLocationName: null,
    category,
    monthlySoftCapVnd: null,
    branchManagerMaxApproveVnd: HR_STAFF_EXPENSE_DEFAULT_BRANCH_CAP_VND,
    vatInvoiceThresholdVnd: HR_STAFF_EXPENSE_DEFAULT_VAT_THRESHOLD_VND,
    requireReceipt: false,
    active: true,
    isDefault: true,
    createdAt: null,
    updatedAt: null,
  };
}

export function resolveEffectivePolicyFromRows(
  rows: readonly RawPolicyRow[],
  legalEntityId: string,
  category: HrStaffExpenseCategoryValue,
  workLocationId: string | null,
): EffectiveStaffExpensePolicy {
  const branchPolicy =
    workLocationId !== null
      ? rows.find(
          (r) =>
            r.active &&
            r.legal_entity_id === legalEntityId &&
            r.work_location_id === workLocationId &&
            r.category === category,
        )
      : undefined;
  const entityPolicy = rows.find(
    (r) =>
      r.active &&
      r.legal_entity_id === legalEntityId &&
      r.work_location_id === null &&
      r.category === category,
  );
  const chosen = branchPolicy ?? entityPolicy;
  const rawBranchCap =
    branchPolicy?.branch_manager_max_approve_vnd ??
    entityPolicy?.branch_manager_max_approve_vnd ??
    HR_STAFF_EXPENSE_DEFAULT_BRANCH_CAP_VND;

  return {
    monthlySoftCapVnd:
      chosen?.monthly_soft_cap_vnd !== null && chosen?.monthly_soft_cap_vnd !== undefined
        ? normalizeStage6bMoney(chosen.monthly_soft_cap_vnd)
        : null,
    branchManagerMaxApproveVnd: normalizeStage6bMoney(rawBranchCap),
    vatInvoiceThresholdVnd: chosen
      ? normalizeStage6bMoney(chosen.vat_invoice_threshold_vnd)
      : HR_STAFF_EXPENSE_DEFAULT_VAT_THRESHOLD_VND,
    requireReceipt: chosen ? chosen.require_receipt : false,
  };
}

export async function loadActivePolicyRows(
  trx: Trx,
  orgId: string,
  legalEntityIds: readonly string[],
): Promise<RawPolicyRow[]> {
  if (legalEntityIds.length === 0) return [];
  const rows = await trx
    .selectFrom('ludy_hr.staff_expense_policy')
    .select([
      'id',
      'legal_entity_id',
      'work_location_id',
      'category',
      'monthly_soft_cap_vnd',
      'branch_manager_max_approve_vnd',
      'vat_invoice_threshold_vnd',
      'require_receipt',
      'active',
      'created_at',
      'updated_at',
    ])
    .where('org_id', '=', orgId)
    .where('legal_entity_id', 'in', [...new Set(legalEntityIds)])
    .where('active', '=', true)
    .execute();
  return rows as unknown as RawPolicyRow[];
}

export async function loadCrossTableDuplicateInfos(
  trx: Trx,
  orgId: string,
  targets: readonly DuplicateCandidate[],
  options: {
    employeeId?: string | undefined;
    legalEntityId?: string | undefined;
    excludeErased?: boolean | undefined;
  } = {},
): Promise<Map<string, DuplicateInfo>> {
  const result = new Map<string, DuplicateInfo>();
  for (const t of targets) {
    result.set(t.id, NO_DUPLICATE_INFO);
  }

  const probeRows = targets
    .filter((t) => isUnrejectedStatus(t.status))
    .map((t) => ({
      id: t.id,
      norm_vendor: normalizeLookupText(t.vendorName),
      norm_inv: normalizeLookupText(t.invoiceNumber),
      expense_on: iso(t.expenseOn),
      amount: normalizeStage6bMoney(t.amount),
      sha256: t.receiptSha256,
    }))
    .filter((t) => t.norm_inv !== null || t.norm_vendor !== null || t.sha256 !== null);

  if (probeRows.length === 0) {
    return result;
  }

  const empFilter =
    options.employeeId !== undefined
      ? sql`AND x.employee_id = ${options.employeeId}::uuid`
      : sql``;
  const claimLeFilter =
    options.legalEntityId !== undefined
      ? sql`AND c.legal_entity_id = ${options.legalEntityId}::uuid AND ${legalEntityScopeSql('c.legal_entity_id')}`
      : sql``;
  const tripLeFilter =
    options.legalEntityId !== undefined
      ? sql`AND b.legal_entity_id = ${options.legalEntityId}::uuid AND ${legalEntityScopeSql('b.legal_entity_id')}`
      : sql``;
  const claimErasedJoin = options.excludeErased
    ? sql`INNER JOIN ludy_hr.payroll_employee ec ON ec.org_id = c.org_id AND ec.id = c.employee_id AND ec.erased_at IS NULL`
    : sql``;
  const tripErasedJoin = options.excludeErased
    ? sql`INNER JOIN ludy_hr.payroll_employee eb ON eb.org_id = b.org_id AND eb.id = b.employee_id AND eb.erased_at IS NULL`
    : sql``;

  const { rows: aggRows } = await sql<{
    target_id: string;
    match_count: number;
    invoice_count: number;
    sha_count: number;
    vendor_count: number;
  }>`
    WITH targets AS (
      SELECT
        t.id AS target_key,
        CASE
          WHEN t.id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN t.id::uuid
          ELSE ${ZERO_UUID}::uuid
        END AS target_uuid,
        t.norm_vendor,
        t.norm_inv,
        t.expense_on::date AS expense_on,
        t.amount::numeric(18, 2) AS amount,
        t.sha256
      FROM pg_catalog.jsonb_to_recordset(${JSON.stringify(probeRows)}::jsonb) AS t(
        id text,
        norm_vendor text,
        norm_inv text,
        expense_on text,
        amount text,
        sha256 text
      )
    ),
    expense_pool AS (
      SELECT
        c.id,
        c.employee_id,
        c.status,
        c.expense_on,
        c.amount::numeric(18, 2) AS amount,
        c.vendor_name,
        c.invoice_number,
        c.receipt_sha256
      FROM ludy_hr.staff_expense_claim c
      ${claimErasedJoin}
      WHERE c.org_id = ${orgId}::uuid
        AND c.status IN ('draft', 'submitted', 'approved')
        ${claimLeFilter}
      UNION ALL
      SELECT
        b.id,
        b.employee_id,
        b.status,
        b.expense_on,
        b.amount::numeric(18, 2) AS amount,
        b.vendor_name,
        b.invoice_number,
        b.receipt_sha256
      FROM ludy_hr.business_trip_expense b
      ${tripErasedJoin}
      WHERE b.org_id = ${orgId}::uuid
        AND b.status IN ('draft', 'submitted', 'approved')
        ${tripLeFilter}
    )
    SELECT
      t.target_key AS target_id,
      pg_catalog.count(DISTINCT x.id)::int AS match_count,
      pg_catalog.count(DISTINCT x.id) FILTER (
        WHERE t.norm_inv IS NOT NULL
          AND x.invoice_number IS NOT NULL
          AND pg_catalog.lower(pg_catalog.btrim(x.invoice_number)) = t.norm_inv
          AND x.expense_on = t.expense_on
          AND x.amount = t.amount
      )::int AS invoice_count,
      pg_catalog.count(DISTINCT x.id) FILTER (
        WHERE t.sha256 IS NOT NULL
          AND x.receipt_sha256 IS NOT NULL
          AND x.receipt_sha256 = t.sha256
      )::int AS sha_count,
      pg_catalog.count(DISTINCT x.id) FILTER (
        WHERE t.norm_vendor IS NOT NULL
          AND x.vendor_name IS NOT NULL
          AND pg_catalog.lower(pg_catalog.btrim(x.vendor_name)) = t.norm_vendor
          AND x.expense_on = t.expense_on
          AND x.amount = t.amount
      )::int AS vendor_count
    FROM targets t
    JOIN expense_pool x
      ON x.id <> t.target_uuid
     ${empFilter}
     AND (
       (
         t.norm_inv IS NOT NULL
         AND x.invoice_number IS NOT NULL
         AND pg_catalog.lower(pg_catalog.btrim(x.invoice_number)) = t.norm_inv
         AND x.expense_on = t.expense_on
         AND x.amount = t.amount
       )
       OR (
         t.sha256 IS NOT NULL
         AND x.receipt_sha256 IS NOT NULL
         AND x.receipt_sha256 = t.sha256
       )
       OR (
         t.norm_vendor IS NOT NULL
         AND x.vendor_name IS NOT NULL
         AND pg_catalog.lower(pg_catalog.btrim(x.vendor_name)) = t.norm_vendor
         AND x.expense_on = t.expense_on
         AND x.amount = t.amount
       )
     )
    GROUP BY t.target_key
  `.execute(trx);

  for (const row of aggRows) {
    const reasons: HrStaffExpenseDuplicateReason[] = [];
    if (row.invoice_count > 0) reasons.push('invoice_tuple');
    if (row.sha_count > 0) reasons.push('receipt_sha256');
    if (row.vendor_count > 0) reasons.push('vendor_tuple');
    result.set(row.target_id, {
      duplicateWarning: row.match_count > 0,
      duplicateMatchCount: row.match_count,
      duplicateReasons: HR_STAFF_EXPENSE_DUPLICATE_REASONS.filter((r) => reasons.includes(r)),
    });
  }

  return result;
}

async function readHrReceiptAiGates(ctx: QueryContext): Promise<{
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}> {
  const { rows } = await sql<{ ai_stopped: boolean; budget_spent: boolean }>`
    SELECT
      (
        ludy_kernel.global_kill_switch_on('ai')
        OR EXISTS (
          SELECT 1 FROM ludy_kernel.kill_switch k
           WHERE k.org_id = ${ctx.orgId}::uuid
             AND k.released_at IS NULL
             AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'hr'))
        )
      ) AS ai_stopped,
      ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'hr', NULL::uuid) AS budget_spent
  `.execute(ctx.trx);
  return {
    aiStopped: rows[0]?.ai_stopped === true,
    aiBudgetSpent: rows[0]?.budget_spent === true,
  };
}

export function monthDateRange(ym: string): { start: string; nextStart: string } {
  const [yearStr, monthStr] = ym.split('-');
  const year = Number(yearStr);
  const month = Number(monthStr);
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  return {
    start: `${ym}-01`,
    nextStart: `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}-01`,
  };
}

async function loadActiveBranchManagerUserId(
  trx: Trx,
  orgId: string,
  workLocationId: string | null,
): Promise<string | null> {
  if (workLocationId === null) return null;
  const loc = await trx
    .selectFrom('ludy_hr.work_location')
    .select(['manager_user_id'])
    .where('org_id', '=', orgId)
    .where('id', '=', workLocationId)
    .where('archived_at', 'is', null)
    .executeTakeFirst();
  return loc?.manager_user_id ?? null;
}

async function resolveActiveHomeLocationId(
  trx: Trx,
  orgId: string,
  employeeId: string,
  legalEntityId: string,
): Promise<string | null> {
  const empLoc = await trx
    .selectFrom('ludy_hr.payroll_employee')
    .select(['home_location_id'])
    .where('org_id', '=', orgId)
    .where('id', '=', employeeId)
    .executeTakeFirst();
  if (!empLoc?.home_location_id) return null;
  const activeLoc = await trx
    .selectFrom('ludy_hr.work_location')
    .select(['id'])
    .where('org_id', '=', orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('id', '=', empLoc.home_location_id)
    .where('archived_at', 'is', null)
    .executeTakeFirst();
  return activeLoc?.id ?? null;
}

async function loadShiftVisibleEmployeeNames(
  trx: Trx,
  orgId: string,
  legalEntityIds: readonly string[],
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const uniqueLes = [...new Set(legalEntityIds)];
  for (const leId of uniqueLes) {
    const res = await sql<{ id: string; display_name: string }>`
      SELECT id, display_name
        FROM ludy_hr.shift_visible_employees(${orgId}::uuid, ${leId}::uuid)
    `.execute(trx);
    for (const row of res.rows) {
      map.set(row.id, row.display_name);
    }
  }
  return map;
}

async function lockAndVerifyActiveEmployeeForReviewer(
  trx: Trx,
  orgId: string,
  employeeId: string,
  isOwnerOrAdmin: boolean,
): Promise<void> {
  if (isOwnerOrAdmin) {
    const empRecord = await loadActiveEmployeeStatus(trx, orgId, employeeId);
    if (!empRecord || empRecord.erased_at !== null || empRecord.status !== 'active') {
      throw employeeInactive();
    }
    return;
  }
  // Branch managers (member role) cannot SELECT other employees from ludy_hr.payroll_employee directly;
  // reuse the whitelisted branch-aware definer ludy_hr.lock_shift_employee_active (zero salary exposure).
  const res = await sql<{ status: string; is_erased: boolean }>`
    SELECT status, is_erased
      FROM ludy_hr.lock_shift_employee_active(${orgId}::uuid, ${employeeId}::uuid)
  `.execute(trx);
  const row = res.rows[0];
  if (!row || row.is_erased || row.status !== 'active') {
    throw employeeInactive();
  }
}

function toPolicyView(
  row: RawPolicyRow,
  locationLabels: Map<string, { code: string; name: string }>,
  entityCapByCategory?: Map<HrStaffExpenseCategoryValue, string>,
): HrStaffExpensePolicyView {
  const effectiveBranchCap =
    row.branch_manager_max_approve_vnd !== null
      ? normalizeStage6bMoney(row.branch_manager_max_approve_vnd)
      : (entityCapByCategory?.get(row.category) ?? HR_STAFF_EXPENSE_DEFAULT_BRANCH_CAP_VND);
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    workLocationId: row.work_location_id,
    workLocationName: row.work_location_id ? (locationLabels.get(row.work_location_id)?.name ?? null) : null,
    category: row.category,
    monthlySoftCapVnd:
      row.monthly_soft_cap_vnd !== null ? normalizeStage6bMoney(row.monthly_soft_cap_vnd) : null,
    branchManagerMaxApproveVnd: effectiveBranchCap,
    vatInvoiceThresholdVnd: normalizeStage6bMoney(row.vat_invoice_threshold_vnd),
    requireReceipt: row.require_receipt,
    active: row.active,
    isDefault: false,
    createdAt: isoTimestamp(row.created_at),
    updatedAt: isoTimestamp(row.updated_at),
  };
}

function buildEffectivePolicyListForScope(
  legalEntityId: string,
  rows: readonly RawPolicyRow[],
  locationLabels: Map<string, { code: string; name: string }>,
  options: { workLocationId?: string | null | undefined; includeInactive: boolean },
): { usingDefaults: boolean; items: HrStaffExpensePolicyView[] } {
  const entityCapByCategory = new Map<HrStaffExpenseCategoryValue, string>();
  for (const r of rows) {
    if (r.active && r.work_location_id === null && r.branch_manager_max_approve_vnd !== null) {
      entityCapByCategory.set(r.category, normalizeStage6bMoney(r.branch_manager_max_approve_vnd));
    }
  }
  const configuredViews = rows.map((r) => toPolicyView(r, locationLabels, entityCapByCategory));
  if (configuredViews.length === 0) {
    return {
      usingDefaults: true,
      items: HR_STAFF_EXPENSE_CATEGORY_VALUES.map((cat) => defaultPolicyView(legalEntityId, cat)),
    };
  }

  const coveredCategories = new Set<HrStaffExpenseCategoryValue>();
  for (const r of rows) {
    if (!r.active) continue;
    if (options.workLocationId !== undefined) {
      if (r.work_location_id === options.workLocationId || r.work_location_id === null) {
        coveredCategories.add(r.category);
      }
    } else if (r.work_location_id === null) {
      coveredCategories.add(r.category);
    }
  }

  const defaults = HR_STAFF_EXPENSE_CATEGORY_VALUES.filter((cat) => !coveredCategories.has(cat)).map(
    (cat) => defaultPolicyView(legalEntityId, cat),
  );

  return {
    usingDefaults: false,
    items: [...configuredViews, ...defaults],
  };
}

function toClaimView(
  row: RawClaimRow,
  params: {
    callerUserId: string;
    selfEmployeeId: string | null;
    isOwnerOrAdmin: boolean;
    soleOwner: boolean;
    managedLocationIds: ReadonlySet<string>;
    deptNames: Map<string, { name: string; active: boolean; managerUserId: string | null }>;
    locationLabels: Map<string, { code: string; name: string }>;
    policyRows: readonly RawPolicyRow[];
    dupMap: Map<string, DuplicateInfo>;
  },
): HrStaffExpenseView {
  const isSelf = params.selfEmployeeId !== null && row.employee_id === params.selfEmployeeId;
  const isCreator = row.created_by !== null && row.created_by === params.callerUserId;
  const isManagedBranch =
    row.work_location_id !== null && params.managedLocationIds.has(row.work_location_id);
  const canReviewScope = params.isOwnerOrAdmin || isManagedBranch;
  const effectivePolicy = resolveEffectivePolicyFromRows(
    params.policyRows,
    row.legal_entity_id,
    row.category,
    row.work_location_id,
  );
  const amountNorm = normalizeStage6bMoney(row.amount);
  const exceedsCap =
    !params.isOwnerOrAdmin &&
    isManagedBranch &&
    money(amountNorm).gt(money(effectivePolicy.branchManagerMaxApproveVnd));
  const blockedSelfApproval = (isSelf || isCreator) && !params.soleOwner;
  const canApprove =
    row.status === 'submitted' && canReviewScope && !blockedSelfApproval && !exceedsCap;
  const canReject = row.status === 'submitted' && canReviewScope;
  const canEditDraft = row.status === 'draft' && isSelf;
  const canSubmitDraft = row.status === 'draft' && isSelf;
  const canCancel = (row.status === 'draft' || row.status === 'submitted') && isSelf;
  const missingVatInvoiceWarning =
    !row.has_vat_invoice && money(amountNorm).gte(money(effectivePolicy.vatInvoiceThresholdVnd));
  const dup = params.dupMap.get(row.id) ?? NO_DUPLICATE_INFO;

  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    employeeId: row.employee_id,
    employeeName:
      row.employee_erased_at !== null || !row.employee_name ? HR_ERASED_NAME : row.employee_name,
    departmentId: row.department_id,
    departmentName: row.department_id ? (params.deptNames.get(row.department_id)?.name ?? null) : null,
    workLocationId: row.work_location_id,
    workLocationName: row.work_location_id
      ? (params.locationLabels.get(row.work_location_id)?.name ?? null)
      : null,
    category: row.category,
    expenseOn: iso(row.expense_on),
    amount: amountNorm,
    vendorName: row.vendor_name,
    invoiceNumber: row.invoice_number,
    hasVatInvoice: row.has_vat_invoice,
    description: row.description,
    receipt: buildReceiptMeta(row),
    ocrSuggested: row.ocr_suggested,
    status: row.status,
    settlementMode: row.settlement_mode,
    settlementMonth: row.settlement_month,
    payrollRunId: row.payroll_run_id,
    financeProposalId: row.finance_proposal_id,
    settledAt: isoTimestamp(row.settled_at),
    reviewedBy: row.reviewed_by,
    reviewedAt: isoTimestamp(row.reviewed_at),
    decisionNote: row.decision_note,
    createdAt: isoTimestamp(row.created_at) ?? new Date(0).toISOString(),
    updatedAt: isoTimestamp(row.updated_at) ?? new Date(0).toISOString(),
    canEditDraft,
    canSubmitDraft,
    canCancel,
    canApprove,
    canReject,
    exceedsBranchCap: exceedsCap,
    branchCapVnd: params.isOwnerOrAdmin ? null : effectivePolicy.branchManagerMaxApproveVnd,
    missingVatInvoiceWarning,
    duplicateWarning: dup.duplicateWarning,
    duplicateMatchCount: dup.duplicateMatchCount,
    duplicateReasons: dup.duplicateReasons,
  };
}

// ============================================================================
// Policies: zero-setup VN SME defaults + owner/admin upsert/archive
// ============================================================================

export const staffExpensePolicyList = defineQuery({
  name: 'hr.staff_expense.policy.list',
  input: zHrStaffExpensePolicyList,
  access: STAFF_ROLES,
  handler: async (ctx, input): Promise<HrStaffExpensePolicyListResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
    const isOwnerOrAdmin = role === 'owner' || role === 'admin';

    let legalEntityId: string;
    if (isOwnerOrAdmin) {
      legalEntityId = await resolveEntity(ctx, input.legalEntityId);
      await assertLegalEntityAllowed(ctx, legalEntityId);
    } else {
      const selfEmp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
      const managed = await loadManagedLocationSet(ctx.trx, ctx.orgId, callerUserId);
      const fallbackLe = selfEmp?.legal_entity_id ?? managed[0]?.legal_entity_id;
      if (!fallbackLe && !input.legalEntityId) {
        throw selfNotLinked();
      }
      legalEntityId = input.legalEntityId ?? fallbackLe!;
      await assertLegalEntityAllowed(ctx, legalEntityId);
    }

    let query = ctx.trx
      .selectFrom('ludy_hr.staff_expense_policy')
      .select([
        'id',
        'legal_entity_id',
        'work_location_id',
        'category',
        'monthly_soft_cap_vnd',
        'branch_manager_max_approve_vnd',
        'vat_invoice_threshold_vnd',
        'require_receipt',
        'active',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .orderBy('work_location_id', 'asc')
      .orderBy('category', 'asc');

    if (!input.includeInactive) {
      query = query.where('active', '=', true);
    }
    if (input.workLocationId !== undefined) {
      query = query.where((eb) =>
        eb.or([
          eb('work_location_id', '=', input.workLocationId!),
          eb('work_location_id', 'is', null),
        ]),
      );
    }

    const rows = (await query.execute()) as unknown as RawPolicyRow[];
    const locationLabels = await loadWorkLocationLabels(
      ctx.trx,
      ctx.orgId,
      rows.map((r) => r.work_location_id),
    );
    const { usingDefaults, items } = buildEffectivePolicyListForScope(
      legalEntityId,
      rows,
      locationLabels,
      { workLocationId: input.workLocationId, includeInactive: input.includeInactive },
    );

    return {
      legalEntityId,
      usingDefaults,
      items,
    };
  },
});

export const staffExpensePolicyUpsert = defineCommand({
  name: 'hr.staff_expense.policy.upsert',
  input: zHrStaffExpensePolicyUpsert,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'staff_expense_policy', [
      'id',
      'legal_entity_id',
      'work_location_id',
      'category',
      'monthly_soft_cap_vnd',
      'branch_manager_max_approve_vnd',
      'vat_invoice_threshold_vnd',
      'require_receipt',
      'active',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrStaffExpensePolicyActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const legalEntityId = await resolveEntity(ctx, input.legalEntityId);
    await assertLegalEntityAllowed(ctx, legalEntityId);

    const workLocationId = input.workLocationId ?? null;
    if (workLocationId !== null) {
      await resolveWorkLocation(ctx.trx, ctx.orgId, workLocationId, legalEntityId);
    }

    const monthlySoftCapVnd =
      input.monthlySoftCapVnd !== undefined && input.monthlySoftCapVnd !== null
        ? normalizeStage6bMoney(input.monthlySoftCapVnd)
        : null;
    const branchManagerMaxApproveVnd =
      input.branchManagerMaxApproveVnd !== undefined && input.branchManagerMaxApproveVnd !== null
        ? normalizeStage6bMoney(input.branchManagerMaxApproveVnd)
        : null;
    const vatInvoiceThresholdVnd = normalizeStage6bMoney(input.vatInvoiceThresholdVnd);

    let existingQuery = ctx.trx
      .selectFrom('ludy_hr.staff_expense_policy')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('category', '=', input.category)
      .where('active', '=', true)
      .forUpdate();

    existingQuery =
      workLocationId === null
        ? existingQuery.where('work_location_id', 'is', null)
        : existingQuery.where('work_location_id', '=', workLocationId);

    const existing = await existingQuery.executeTakeFirst();

    let policyId: string;
    if (existing) {
      await ctx.trx
        .updateTable('ludy_hr.staff_expense_policy')
        .set({
          monthly_soft_cap_vnd: monthlySoftCapVnd,
          branch_manager_max_approve_vnd: branchManagerMaxApproveVnd,
          vat_invoice_threshold_vnd: vatInvoiceThresholdVnd,
          require_receipt: input.requireReceipt,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
      policyId = existing.id;
    } else {
      const inserted = await ctx.trx
        .insertInto('ludy_hr.staff_expense_policy')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: legalEntityId,
          work_location_id: workLocationId,
          category: input.category,
          monthly_soft_cap_vnd: monthlySoftCapVnd,
          branch_manager_max_approve_vnd: branchManagerMaxApproveVnd,
          vat_invoice_threshold_vnd: vatInvoiceThresholdVnd,
          require_receipt: input.requireReceipt,
          active: true,
          created_by: callerUserId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      policyId = inserted.id;
    }

    ctx.audit({
      policyId,
      legalEntityId,
      workLocationId,
      category: input.category,
      hasMonthlySoftCap: monthlySoftCapVnd !== null,
      hasBranchCapOverride: branchManagerMaxApproveVnd !== null,
      requireReceipt: input.requireReceipt,
      active: true,
    });

    return {
      policyId,
      category: input.category,
      workLocationId,
      active: true,
    };
  },
});

export const staffExpensePolicyArchive = defineCommand({
  name: 'hr.staff_expense.policy.archive',
  input: zHrStaffExpensePolicyRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { policyId: string }) => ({
    type: 'hr.staff_expense_policy',
    id: input.policyId,
  }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'staff_expense_policy', ['active', 'updated_at'])],
  handler: async (ctx, input): Promise<HrStaffExpensePolicyActionResult> => {
    const existing = await ctx.trx
      .selectFrom('ludy_hr.staff_expense_policy')
      .select(['id', 'legal_entity_id', 'work_location_id', 'category', 'active'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.policyId)
      .forUpdate()
      .executeTakeFirst();

    if (!existing) throw policyNotFound();
    await assertLegalEntityAllowed(ctx, existing.legal_entity_id);

    if (existing.active) {
      await ctx.trx
        .updateTable('ludy_hr.staff_expense_policy')
        .set({ active: false, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    }

    ctx.audit({
      policyId: existing.id,
      legalEntityId: existing.legal_entity_id,
      workLocationId: existing.work_location_id,
      category: existing.category,
      active: false,
    });

    return {
      policyId: existing.id,
      category: existing.category as HrStaffExpenseCategoryValue,
      workLocationId: existing.work_location_id,
      active: false,
    };
  },
});

// ============================================================================
// Self-service claims: list, check_duplicate, submit, update_draft, submit_draft, cancel, OCR
// ============================================================================

export const selfStaffExpenseList = defineQuery({
  name: 'hr.self.staff_expense.list',
  input: zHrSelfStaffExpenseList,
  access: STAFF_ROLES,
  handler: async (ctx, input): Promise<HrSelfStaffExpenseListResult> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) {
      return {
        employeeId: null,
        employeeName: null,
        homeLocationId: null,
        workLocations: [],
        policies: [],
        items: [],
        totals: computeTotals([]),
      };
    }

    const empLocationRow = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['home_location_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', emp.id)
      .executeTakeFirst();
    const homeLocationId = empLocationRow?.home_location_id ?? null;

    const activeWorkLocations = await ctx.trx
      .selectFrom('ludy_hr.work_location')
      .select(['id', 'code', 'name'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', emp.legal_entity_id)
      .where('archived_at', 'is', null)
      .orderBy('name', 'asc')
      .execute();

    let claimQuery = ctx.trx
      .selectFrom('ludy_hr.staff_expense_claim as c')
      .innerJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'c.org_id').onRef('e.id', '=', 'c.employee_id'),
      )
      .select([
        'c.id',
        'c.legal_entity_id',
        'c.employee_id',
        'e.display_name as employee_name',
        'e.erased_at as employee_erased_at',
        'c.department_id',
        'c.work_location_id',
        'c.category',
        'c.expense_on',
        'c.amount',
        'c.vendor_name',
        'c.invoice_number',
        'c.has_vat_invoice',
        'c.description',
        'c.receipt_filename',
        'c.receipt_mime_type',
        'c.receipt_size_bytes',
        'c.receipt_sha256',
        'c.ocr_suggested',
        'c.status',
        'c.settlement_mode',
        'c.settlement_month',
        'c.payroll_run_id',
        'c.finance_proposal_id',
        'c.settled_at',
        'c.reviewed_by',
        'c.reviewed_at',
        'c.decision_note',
        'c.created_by',
        'c.created_at',
        'c.updated_at',
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.employee_id', '=', emp.id)
      .orderBy('c.expense_on', 'desc')
      .orderBy('c.created_at', 'desc')
      .limit(input.limit);

    if (input.status !== undefined) {
      claimQuery = claimQuery.where('c.status', '=', input.status);
    }
    if (input.category !== undefined) {
      claimQuery = claimQuery.where('c.category', '=', input.category);
    }
    if (input.workLocationId !== undefined) {
      claimQuery = claimQuery.where('c.work_location_id', '=', input.workLocationId);
    }

    const rawClaims = (await claimQuery.execute()) as unknown as RawClaimRow[];
    const policyRows = await loadActivePolicyRows(ctx.trx, ctx.orgId, [emp.legal_entity_id]);

    const role = requireStage6bRole(ctx.role);
    const isOwnerOrAdmin = role === 'owner' || role === 'admin';
    const soleOwner = await isSoleOwnerOrg(ctx.trx, ctx.orgId, callerUserId, role);
    const managedLocations = isOwnerOrAdmin
      ? []
      : await loadManagedLocationSet(ctx.trx, ctx.orgId, callerUserId);
    const managedLocationIds = new Set(managedLocations.map((l) => l.id));

    const deptNames = await loadDepartmentNameMap(
      ctx.trx,
      ctx.orgId,
      [...new Set(rawClaims.map((r) => r.department_id).filter((id): id is string => id !== null))],
    );
    const locationLabels = await loadWorkLocationLabels(ctx.trx, ctx.orgId, [
      ...rawClaims.map((r) => r.work_location_id),
      ...policyRows.map((p) => p.work_location_id),
    ]);
    const dupMap = await loadCrossTableDuplicateInfos(
      ctx.trx,
      ctx.orgId,
      rawClaims.map((r) => ({
        id: r.id,
        status: r.status,
        vendorName: r.vendor_name,
        invoiceNumber: r.invoice_number,
        amount: r.amount,
        expenseOn: r.expense_on,
        receiptSha256: r.receipt_sha256,
      })),
      isOwnerOrAdmin ? {} : { employeeId: emp.id },
    );

    const { items: policies } = buildEffectivePolicyListForScope(
      emp.legal_entity_id,
      policyRows,
      locationLabels,
      { workLocationId: homeLocationId, includeInactive: false },
    );

    const items = rawClaims.map((row) =>
      toClaimView(row, {
        callerUserId,
        selfEmployeeId: emp.id,
        isOwnerOrAdmin,
        soleOwner,
        managedLocationIds,
        deptNames,
        locationLabels,
        policyRows,
        dupMap,
      }),
    );

    return {
      employeeId: emp.id,
      employeeName: emp.display_name,
      homeLocationId,
      workLocations: activeWorkLocations.map((wl) => ({
        id: wl.id,
        code: wl.code,
        name: wl.name,
      })),
      policies,
      items,
      totals: computeTotals(items),
    };
  },
});

export const selfStaffExpenseCheckDuplicate = defineQuery({
  name: 'hr.self.staff_expense.check_duplicate',
  input: zHrSelfStaffExpenseDuplicateCheck,
  access: STAFF_ROLES,
  handler: async (ctx, input): Promise<HrSelfStaffExpenseDuplicateCheckResult> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) return NO_DUPLICATE_INFO;

    const role = requireStage6bRole(ctx.role);
    const isOwnerOrAdmin = role === 'owner' || role === 'admin';
    const probeKey = input.excludeClaimId ?? '__probe__';
    const dupMap = await loadCrossTableDuplicateInfos(
      ctx.trx,
      ctx.orgId,
      [
        {
          id: probeKey,
          status: 'submitted',
          vendorName: input.vendorName ?? null,
          invoiceNumber: input.invoiceNumber ?? null,
          amount: normalizeStage6bMoney(input.amount),
          expenseOn: input.expenseOn,
          receiptSha256: input.receiptSha256 ?? null,
        },
      ],
      isOwnerOrAdmin ? {} : { employeeId: emp.id },
    );
    return dupMap.get(probeKey) ?? NO_DUPLICATE_INFO;
  },
});

export const selfStaffExpenseSubmit = defineCommand({
  name: 'hr.self.staff_expense.submit',
  input: zHrSelfStaffExpenseSubmit,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'staff_expense_claim', [
      'id',
      'legal_entity_id',
      'employee_id',
      'department_id',
      'work_location_id',
      'category',
      'expense_on',
      'amount',
      'vendor_name',
      'invoice_number',
      'has_vat_invoice',
      'description',
      'receipt_filename',
      'receipt_mime_type',
      'receipt_size_bytes',
      'receipt_sha256',
      'ocr_suggested',
      'status',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrStaffExpenseActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    await lockEmployeeErasure(ctx.trx, ctx.orgId, emp.id);
    const record = await loadActiveEmployeeStatus(ctx.trx, ctx.orgId, emp.id);
    if (!record || record.erased_at !== null || record.status !== 'active') {
      throw employeeInactive();
    }

    const role = requireStage6bRole(ctx.role);
    const isOwnerOrAdmin = role === 'owner' || role === 'admin';
    const activeHomeLocationId = await resolveActiveHomeLocationId(
      ctx.trx,
      ctx.orgId,
      emp.id,
      record.legal_entity_id,
    );

    let workLocationId: string | null = activeHomeLocationId;
    if (input.workLocationId !== undefined) {
      if (!isOwnerOrAdmin && input.workLocationId !== activeHomeLocationId) {
        throw new DomainError(
          'HR_STAFF_EXPENSE_BRANCH_FORBIDDEN',
          403,
          'Chỉ được tạo đề nghị hoàn ứng cho chi nhánh làm việc của mình',
        );
      }
      if (input.workLocationId !== null) {
        await resolveWorkLocation(ctx.trx, ctx.orgId, input.workLocationId, record.legal_entity_id);
      }
      workLocationId = input.workLocationId;
    }

    const policyRows = await loadActivePolicyRows(ctx.trx, ctx.orgId, [record.legal_entity_id]);
    const effectivePolicy = resolveEffectivePolicyFromRows(
      policyRows,
      record.legal_entity_id,
      input.category,
      workLocationId,
    );
    if (!input.saveAsDraft && effectivePolicy.requireReceipt && !input.receipt) {
      throw receiptRequired();
    }

    const normalizedAmount = normalizeStage6bMoney(input.amount);
    const initialStatus: HrStaffExpenseStatusValue = input.saveAsDraft ? 'draft' : 'submitted';

    const inserted = await ctx.trx
      .insertInto('ludy_hr.staff_expense_claim')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: record.legal_entity_id,
        employee_id: emp.id,
        department_id: record.department_id,
        work_location_id: workLocationId,
        category: input.category,
        expense_on: input.expenseOn,
        amount: normalizedAmount,
        vendor_name: input.vendorName ?? null,
        invoice_number: input.invoiceNumber ?? null,
        has_vat_invoice: input.hasVatInvoice,
        description: input.description ?? null,
        receipt_filename: input.receipt?.filename ?? null,
        receipt_mime_type: input.receipt?.mimeType ?? null,
        receipt_size_bytes: input.receipt?.sizeBytes ?? null,
        receipt_sha256: input.receipt?.sha256 ?? null,
        ocr_suggested: input.ocrSuggested,
        status: initialStatus,
        created_by: callerUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'status'])
      .executeTakeFirstOrThrow();

    const dupMap = await loadCrossTableDuplicateInfos(
      ctx.trx,
      ctx.orgId,
      [
        {
          id: inserted.id,
          status: inserted.status as HrStaffExpenseStatusValue,
          vendorName: input.vendorName ?? null,
          invoiceNumber: input.invoiceNumber ?? null,
          amount: normalizedAmount,
          expenseOn: input.expenseOn,
          receiptSha256: input.receipt?.sha256 ?? null,
        },
      ],
      isOwnerOrAdmin ? {} : { employeeId: emp.id },
    );
    const dup = dupMap.get(inserted.id) ?? NO_DUPLICATE_INFO;

    if (inserted.status === 'submitted') {
      const branchManagerUserId = await loadActiveBranchManagerUserId(
        ctx.trx,
        ctx.orgId,
        workLocationId,
      );
      await ctx.emit('hr.approval.waiting', {
        requestKind: 'staff_expense',
        requestId: inserted.id,
        legalEntityId: record.legal_entity_id,
        ...(branchManagerUserId !== null ? { branchManagerUserId } : {}),
      });
    }

    ctx.audit({
      claimId: inserted.id,
      employeeId: emp.id,
      workLocationId,
      category: input.category,
      expenseOn: input.expenseOn,
      status: inserted.status,
      hasReceipt: Boolean(input.receipt),
      hasVatInvoice: input.hasVatInvoice,
      ocrSuggested: input.ocrSuggested,
      duplicateWarning: dup.duplicateWarning,
      duplicateMatchCount: dup.duplicateMatchCount,
    });

    return {
      claimId: inserted.id,
      status: inserted.status as HrStaffExpenseStatusValue,
      duplicateWarning: dup.duplicateWarning,
      duplicateMatchCount: dup.duplicateMatchCount,
      duplicateReasons: dup.duplicateReasons,
    };
  },
});

export const selfStaffExpenseUpdateDraft = defineCommand({
  name: 'hr.self.staff_expense.update_draft',
  input: zHrSelfStaffExpenseUpdateDraft,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: { claimId: string }) => ({
    type: 'hr.staff_expense_claim',
    id: input.claimId,
  }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'staff_expense_claim', [
      'work_location_id',
      'category',
      'expense_on',
      'amount',
      'vendor_name',
      'invoice_number',
      'has_vat_invoice',
      'description',
      'receipt_filename',
      'receipt_mime_type',
      'receipt_size_bytes',
      'receipt_sha256',
      'ocr_suggested',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrStaffExpenseActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    await lockEmployeeErasure(ctx.trx, ctx.orgId, emp.id);
    const record = await loadActiveEmployeeStatus(ctx.trx, ctx.orgId, emp.id);
    if (!record || record.erased_at !== null || record.status !== 'active') {
      throw employeeInactive();
    }

    const existing = await ctx.trx
      .selectFrom('ludy_hr.staff_expense_claim')
      .select([
        'id',
        'legal_entity_id',
        'employee_id',
        'work_location_id',
        'category',
        'expense_on',
        'amount',
        'vendor_name',
        'invoice_number',
        'has_vat_invoice',
        'description',
        'receipt_filename',
        'receipt_mime_type',
        'receipt_size_bytes',
        'receipt_sha256',
        'ocr_suggested',
        'status',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.claimId)
      .where('employee_id', '=', emp.id)
      .forUpdate()
      .executeTakeFirst();

    if (!existing) throw claimNotFound();
    if (existing.status !== 'draft') {
      throw invalidClaimState('Chỉ có thể chỉnh sửa đề nghị hoàn ứng ở trạng thái nháp');
    }

    const role = requireStage6bRole(ctx.role);
    const isOwnerOrAdmin = role === 'owner' || role === 'admin';
    const activeHomeLocationId = await resolveActiveHomeLocationId(
      ctx.trx,
      ctx.orgId,
      emp.id,
      existing.legal_entity_id,
    );

    let nextWorkLocationId = existing.work_location_id;
    if (input.workLocationId !== undefined) {
      if (
        !isOwnerOrAdmin &&
        input.workLocationId !== activeHomeLocationId &&
        input.workLocationId !== existing.work_location_id
      ) {
        throw new DomainError(
          'HR_STAFF_EXPENSE_BRANCH_FORBIDDEN',
          403,
          'Chỉ được gán đề nghị hoàn ứng vào chi nhánh làm việc của mình',
        );
      }
      if (input.workLocationId !== null) {
        await resolveWorkLocation(ctx.trx, ctx.orgId, input.workLocationId, existing.legal_entity_id);
      }
      nextWorkLocationId = input.workLocationId;
    }

    const nextCategory = input.category ?? (existing.category as HrStaffExpenseCategoryValue);
    const nextExpenseOn = input.expenseOn ?? iso(existing.expense_on);
    const nextAmount =
      input.amount !== undefined
        ? normalizeStage6bMoney(input.amount)
        : normalizeStage6bMoney(existing.amount);
    const nextVendorName = input.vendorName !== undefined ? input.vendorName : existing.vendor_name;
    const nextInvoiceNumber =
      input.invoiceNumber !== undefined ? input.invoiceNumber : existing.invoice_number;
    const nextHasVatInvoice = input.hasVatInvoice ?? existing.has_vat_invoice;
    const nextDescription = input.description !== undefined ? input.description : existing.description;
    const nextOcrSuggested = input.ocrSuggested ?? existing.ocr_suggested;

    let nextReceiptFilename = existing.receipt_filename;
    let nextReceiptMimeType = existing.receipt_mime_type;
    let nextReceiptSizeBytes = existing.receipt_size_bytes;
    let nextReceiptSha256 = existing.receipt_sha256;
    if (input.receipt !== undefined) {
      if (input.receipt === null) {
        nextReceiptFilename = null;
        nextReceiptMimeType = null;
        nextReceiptSizeBytes = null;
        nextReceiptSha256 = null;
      } else {
        nextReceiptFilename = input.receipt.filename;
        nextReceiptMimeType = input.receipt.mimeType;
        nextReceiptSizeBytes = input.receipt.sizeBytes;
        nextReceiptSha256 = input.receipt.sha256;
      }
    }

    await ctx.trx
      .updateTable('ludy_hr.staff_expense_claim')
      .set({
        work_location_id: nextWorkLocationId,
        category: nextCategory,
        expense_on: nextExpenseOn,
        amount: nextAmount,
        vendor_name: nextVendorName,
        invoice_number: nextInvoiceNumber,
        has_vat_invoice: nextHasVatInvoice,
        description: nextDescription,
        receipt_filename: nextReceiptFilename,
        receipt_mime_type: nextReceiptMimeType,
        receipt_size_bytes: nextReceiptSizeBytes,
        receipt_sha256: nextReceiptSha256,
        ocr_suggested: nextOcrSuggested,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .where('status', '=', 'draft')
      .execute();

    const dupMap = await loadCrossTableDuplicateInfos(
      ctx.trx,
      ctx.orgId,
      [
        {
          id: existing.id,
          status: 'draft',
          vendorName: nextVendorName,
          invoiceNumber: nextInvoiceNumber,
          amount: nextAmount,
          expenseOn: nextExpenseOn,
          receiptSha256: nextReceiptSha256,
        },
      ],
      isOwnerOrAdmin ? {} : { employeeId: emp.id },
    );
    const dup = dupMap.get(existing.id) ?? NO_DUPLICATE_INFO;

    ctx.audit({
      claimId: existing.id,
      employeeId: emp.id,
      workLocationId: nextWorkLocationId,
      category: nextCategory,
      expenseOn: nextExpenseOn,
      status: 'draft',
      hasReceipt: nextReceiptSha256 !== null,
      hasVatInvoice: nextHasVatInvoice,
      ocrSuggested: nextOcrSuggested,
    });

    return {
      claimId: existing.id,
      status: 'draft',
      duplicateWarning: dup.duplicateWarning,
      duplicateMatchCount: dup.duplicateMatchCount,
      duplicateReasons: dup.duplicateReasons,
    };
  },
});

export const selfStaffExpenseSubmitDraft = defineCommand({
  name: 'hr.self.staff_expense.submit_draft',
  input: zHrStaffExpenseRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: { claimId: string }) => ({
    type: 'hr.staff_expense_claim',
    id: input.claimId,
  }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'staff_expense_claim', ['status', 'updated_at'])],
  handler: async (ctx, input): Promise<HrStaffExpenseActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    await lockEmployeeErasure(ctx.trx, ctx.orgId, emp.id);
    const record = await loadActiveEmployeeStatus(ctx.trx, ctx.orgId, emp.id);
    if (!record || record.erased_at !== null || record.status !== 'active') {
      throw employeeInactive();
    }

    const existing = await ctx.trx
      .selectFrom('ludy_hr.staff_expense_claim')
      .select([
        'id',
        'legal_entity_id',
        'work_location_id',
        'category',
        'expense_on',
        'amount',
        'vendor_name',
        'invoice_number',
        'receipt_sha256',
        'status',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.claimId)
      .where('employee_id', '=', emp.id)
      .forUpdate()
      .executeTakeFirst();

    if (!existing) throw claimNotFound();
    if (existing.status !== 'draft') {
      throw invalidClaimState('Chỉ có thể gửi duyệt đề nghị hoàn ứng đang ở trạng thái nháp');
    }

    const policyRows = await loadActivePolicyRows(ctx.trx, ctx.orgId, [existing.legal_entity_id]);
    const effectivePolicy = resolveEffectivePolicyFromRows(
      policyRows,
      existing.legal_entity_id,
      existing.category as HrStaffExpenseCategoryValue,
      existing.work_location_id,
    );
    if (effectivePolicy.requireReceipt && existing.receipt_sha256 === null) {
      throw receiptRequired();
    }

    const updated = await ctx.trx
      .updateTable('ludy_hr.staff_expense_claim')
      .set({ status: 'submitted', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .where('status', '=', 'draft')
      .returning('id')
      .executeTakeFirst();
    if (!updated) {
      throw invalidClaimState('Trạng thái đề nghị hoàn ứng đã thay đổi, vui lòng thử lại');
    }

    const role = requireStage6bRole(ctx.role);
    const isOwnerOrAdmin = role === 'owner' || role === 'admin';
    const dupMap = await loadCrossTableDuplicateInfos(
      ctx.trx,
      ctx.orgId,
      [
        {
          id: existing.id,
          status: 'submitted',
          vendorName: existing.vendor_name,
          invoiceNumber: existing.invoice_number,
          amount: existing.amount,
          expenseOn: existing.expense_on,
          receiptSha256: existing.receipt_sha256,
        },
      ],
      isOwnerOrAdmin ? {} : { employeeId: emp.id },
    );
    const dup = dupMap.get(existing.id) ?? NO_DUPLICATE_INFO;

    const branchManagerUserId = await loadActiveBranchManagerUserId(
      ctx.trx,
      ctx.orgId,
      existing.work_location_id,
    );
    await ctx.emit('hr.approval.waiting', {
      requestKind: 'staff_expense',
      requestId: existing.id,
      legalEntityId: existing.legal_entity_id,
      ...(branchManagerUserId !== null ? { branchManagerUserId } : {}),
    });

    ctx.audit({
      claimId: existing.id,
      employeeId: emp.id,
      category: existing.category,
      status: 'submitted',
      duplicateWarning: dup.duplicateWarning,
      duplicateMatchCount: dup.duplicateMatchCount,
    });

    return {
      claimId: existing.id,
      status: 'submitted',
      duplicateWarning: dup.duplicateWarning,
      duplicateMatchCount: dup.duplicateMatchCount,
      duplicateReasons: dup.duplicateReasons,
    };
  },
});

export const selfStaffExpenseCancel = defineCommand({
  name: 'hr.self.staff_expense.cancel',
  input: zHrStaffExpenseRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: { claimId: string }) => ({
    type: 'hr.staff_expense_claim',
    id: input.claimId,
  }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'staff_expense_claim', ['status', 'updated_at'])],
  handler: async (ctx, input): Promise<HrStaffExpenseActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    await lockEmployeeErasure(ctx.trx, ctx.orgId, emp.id);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.staff_expense_claim')
      .select(['id', 'category', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.claimId)
      .where('employee_id', '=', emp.id)
      .forUpdate()
      .executeTakeFirst();

    if (!existing) throw claimNotFound();
    if (existing.status !== 'draft' && existing.status !== 'submitted') {
      throw invalidClaimState('Chỉ có thể hủy đề nghị hoàn ứng ở trạng thái nháp hoặc chờ duyệt');
    }

    const updated = await ctx.trx
      .updateTable('ludy_hr.staff_expense_claim')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .where('status', 'in', ['draft', 'submitted'])
      .returning('id')
      .executeTakeFirst();
    if (!updated) {
      throw invalidClaimState('Trạng thái đề nghị hoàn ứng đã thay đổi, vui lòng thử lại');
    }

    ctx.audit({
      claimId: existing.id,
      employeeId: emp.id,
      category: existing.category,
      status: 'cancelled',
    });

    return {
      claimId: existing.id,
      status: 'cancelled',
    };
  },
});

export const selfStaffExpenseOcrAuthorize = defineQuery({
  name: 'hr.self.staff_expense.ocr_authorize',
  input: zHrStaffExpenseOcrAuthorizeInput,
  access: STAFF_ROLES,
  handler: async (ctx): Promise<HrStaffExpenseOcrAuthorizeResult> => {
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, userOf(ctx.actor));
    if (!emp) throw selfNotLinked();
    const gates = await readHrReceiptAiGates(ctx);
    return {
      authorized: true,
      employeeName: emp.display_name,
      aiStopped: gates.aiStopped,
      aiBudgetSpent: gates.aiBudgetSpent,
    };
  },
});

export const selfStaffExpenseOcrAudit = defineCommand({
  name: 'hr.self.staff_expense.ocr_audit',
  input: zHrStaffExpenseOcrAuditInput,
  risk: 'R0',
  sideEffect: 'none',
  access: STAFF_ROLES,
  writes: [],
  handler: async (ctx, input): Promise<{ ok: true }> => {
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, userOf(ctx.actor));
    if (!emp) throw selfNotLinked();
    ctx.audit({
      ocrFormat: input.format,
      detectedFieldCount: input.detectedFieldCount,
      aiReason: input.aiReason,
      autoSaved: false,
    });
    return { ok: true };
  },
});

// ============================================================================
// Review Queue: owner/admin OR branch manager (strict branch scoping, zero salary fields)
// ============================================================================

export const staffExpenseList = defineQuery({
  name: 'hr.staff_expense.list',
  input: zHrStaffExpenseList,
  access: STAFF_ROLES,
  handler: async (ctx, input): Promise<HrStaffExpenseListResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
    const isOwnerOrAdmin = role === 'owner' || role === 'admin';

    const managedLocations = isOwnerOrAdmin
      ? []
      : await loadManagedLocationSet(ctx.trx, ctx.orgId, callerUserId);
    const managedLocationIds = managedLocations.map((l) => l.id);
    const managedSet = new Set(managedLocationIds);

    if (!isOwnerOrAdmin && managedLocationIds.length === 0) {
      throw reviewQueueForbidden();
    }
    if (!isOwnerOrAdmin && input.workLocationId !== undefined && !managedSet.has(input.workLocationId)) {
      throw branchForbidden();
    }
    if (input.legalEntityId !== undefined) {
      await assertLegalEntityAllowed(ctx, input.legalEntityId);
    }

    const selfEmp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    let rawClaims: RawClaimRow[];

    if (isOwnerOrAdmin) {
      let query = ctx.trx
        .selectFrom('ludy_hr.staff_expense_claim as c')
        .leftJoin('ludy_hr.payroll_employee as e', (j) =>
          j.onRef('e.org_id', '=', 'c.org_id').onRef('e.id', '=', 'c.employee_id'),
        )
        .select([
          'c.id',
          'c.legal_entity_id',
          'c.employee_id',
          'e.display_name as employee_name',
          'e.erased_at as employee_erased_at',
          'c.department_id',
          'c.work_location_id',
          'c.category',
          'c.expense_on',
          'c.amount',
          'c.vendor_name',
          'c.invoice_number',
          'c.has_vat_invoice',
          'c.description',
          'c.receipt_filename',
          'c.receipt_mime_type',
          'c.receipt_size_bytes',
          'c.receipt_sha256',
          'c.ocr_suggested',
          'c.status',
          'c.settlement_mode',
          'c.settlement_month',
          'c.payroll_run_id',
          'c.finance_proposal_id',
          'c.settled_at',
          'c.reviewed_by',
          'c.reviewed_at',
          'c.decision_note',
          'c.created_by',
          'c.created_at',
          'c.updated_at',
        ])
        .where('c.org_id', '=', ctx.orgId)
        .orderBy('c.expense_on', 'desc')
        .orderBy('c.created_at', 'desc')
        .limit(input.limit);

      if (input.legalEntityId !== undefined) {
        query = query.where('c.legal_entity_id', '=', input.legalEntityId);
      }
      if (input.workLocationId !== undefined) {
        query = query.where('c.work_location_id', '=', input.workLocationId);
      }
      if (input.category !== undefined) {
        query = query.where('c.category', '=', input.category);
      }
      if (input.status !== undefined) {
        query = query.where('c.status', '=', input.status);
      }
      if (input.month !== undefined) {
        const range = monthDateRange(input.month);
        query = query.where('c.expense_on', '>=', range.start).where('c.expense_on', '<', range.nextStart);
      }
      rawClaims = (await query.execute()) as unknown as RawClaimRow[];
    } else {
      // Branch managers (member role) cannot read other employees from ludy_hr.payroll_employee;
      // query claims directly under branch-manager RLS and enrich display names via shift_visible_employees.
      let query = ctx.trx
        .selectFrom('ludy_hr.staff_expense_claim as c')
        .select([
          'c.id',
          'c.legal_entity_id',
          'c.employee_id',
          'c.department_id',
          'c.work_location_id',
          'c.category',
          'c.expense_on',
          'c.amount',
          'c.vendor_name',
          'c.invoice_number',
          'c.has_vat_invoice',
          'c.description',
          'c.receipt_filename',
          'c.receipt_mime_type',
          'c.receipt_size_bytes',
          'c.receipt_sha256',
          'c.ocr_suggested',
          'c.status',
          'c.settlement_mode',
          'c.settlement_month',
          'c.payroll_run_id',
          'c.finance_proposal_id',
          'c.settled_at',
          'c.reviewed_by',
          'c.reviewed_at',
          'c.decision_note',
          'c.created_by',
          'c.created_at',
          'c.updated_at',
        ])
        .where('c.org_id', '=', ctx.orgId)
        .where('c.work_location_id', 'in', managedLocationIds)
        .where('c.status', '!=', 'draft')
        .orderBy('c.expense_on', 'desc')
        .orderBy('c.created_at', 'desc')
        .limit(input.limit);

      if (input.legalEntityId !== undefined) {
        query = query.where('c.legal_entity_id', '=', input.legalEntityId);
      }
      if (input.workLocationId !== undefined) {
        query = query.where('c.work_location_id', '=', input.workLocationId);
      }
      if (input.category !== undefined) {
        query = query.where('c.category', '=', input.category);
      }
      if (input.status !== undefined) {
        query = query.where('c.status', '=', input.status);
      }
      if (input.month !== undefined) {
        const range = monthDateRange(input.month);
        query = query.where('c.expense_on', '>=', range.start).where('c.expense_on', '<', range.nextStart);
      }
      const claimOnlyRows = (await query.execute()) as unknown as Omit<
        RawClaimRow,
        'employee_name' | 'employee_erased_at'
      >[];
      const nameMap = await loadShiftVisibleEmployeeNames(
        ctx.trx,
        ctx.orgId,
        claimOnlyRows.map((r) => r.legal_entity_id),
      );
      if (selfEmp) {
        nameMap.set(selfEmp.id, selfEmp.display_name);
      }
      rawClaims = claimOnlyRows.map((r) => ({
        ...r,
        employee_name: nameMap.get(r.employee_id) ?? null,
        employee_erased_at: null,
      }));
    }

    const soleOwner = await isSoleOwnerOrg(ctx.trx, ctx.orgId, callerUserId, role);

    const policyRows = await loadActivePolicyRows(
      ctx.trx,
      ctx.orgId,
      rawClaims.map((r) => r.legal_entity_id),
    );
    const deptNames = await loadDepartmentNameMap(
      ctx.trx,
      ctx.orgId,
      [...new Set(rawClaims.map((r) => r.department_id).filter((id): id is string => id !== null))],
    );
    const locationLabels = await loadWorkLocationLabels(
      ctx.trx,
      ctx.orgId,
      rawClaims.map((r) => r.work_location_id),
    );
    const dupMap = await loadCrossTableDuplicateInfos(
      ctx.trx,
      ctx.orgId,
      rawClaims.map((r) => ({
        id: r.id,
        status: r.status,
        vendorName: r.vendor_name,
        invoiceNumber: r.invoice_number,
        amount: r.amount,
        expenseOn: r.expense_on,
        receiptSha256: r.receipt_sha256,
      })),
    );

    const items = rawClaims.map((row) =>
      toClaimView(row, {
        callerUserId,
        selfEmployeeId: selfEmp?.id ?? null,
        isOwnerOrAdmin,
        soleOwner,
        managedLocationIds: managedSet,
        deptNames,
        locationLabels,
        policyRows,
        dupMap,
      }),
    );

    return {
      items,
      totals: computeTotals(items),
      scope: isOwnerOrAdmin ? 'org' : 'branch',
      managedLocationIds,
      canManagePolicies: isOwnerOrAdmin,
    };
  },
});

export const staffExpenseApprove = defineCommand({
  name: 'hr.staff_expense.approve',
  input: zHrStaffExpenseApprove,
  risk: 'R2',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: { claimId: string }) => ({
    type: 'hr.staff_expense_claim',
    id: input.claimId,
  }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'staff_expense_claim', [
      'status',
      'reviewed_by',
      'reviewed_at',
      'decision_note',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrStaffExpenseActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
    const isOwnerOrAdmin = role === 'owner' || role === 'admin';

    const managedLocations = isOwnerOrAdmin
      ? []
      : await loadManagedLocationSet(ctx.trx, ctx.orgId, callerUserId);
    const managedSet = new Set(managedLocations.map((l) => l.id));
    if (!isOwnerOrAdmin && managedSet.size === 0) {
      throw reviewQueueForbidden();
    }

    // Non-locking pre-read to acquire lockEmployeeErasure BEFORE claim FOR UPDATE (prevents AB-BA deadlock with erasure).
    const preRead = await ctx.trx
      .selectFrom('ludy_hr.staff_expense_claim')
      .select(['id', 'employee_id', 'work_location_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.claimId)
      .executeTakeFirst();

    if (!preRead) throw claimNotFound();
    if (!isOwnerOrAdmin) {
      if (preRead.work_location_id === null || !managedSet.has(preRead.work_location_id)) {
        throw branchForbidden();
      }
    }

    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);
    await lockAndVerifyActiveEmployeeForReviewer(ctx.trx, ctx.orgId, preRead.employee_id, isOwnerOrAdmin);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.staff_expense_claim')
      .select([
        'id',
        'legal_entity_id',
        'employee_id',
        'work_location_id',
        'category',
        'amount',
        'status',
        'created_by',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.claimId)
      .forUpdate()
      .executeTakeFirst();

    if (!existing) throw claimNotFound();
    if (!isOwnerOrAdmin) {
      if (existing.work_location_id === null || !managedSet.has(existing.work_location_id)) {
        throw branchForbidden();
      }
    }
    if (existing.status !== 'submitted') {
      throw invalidClaimState('Chỉ có thể duyệt đề nghị hoàn ứng đang ở trạng thái chờ duyệt');
    }

    const selfApproved = await assertStage6bNotSelfApprover(
      ctx.trx,
      ctx.orgId,
      callerUserId,
      role,
      existing.employee_id,
      existing.created_by,
      true,
    );

    if (!isOwnerOrAdmin) {
      const policyRows = await loadActivePolicyRows(ctx.trx, ctx.orgId, [existing.legal_entity_id]);
      const effectivePolicy = resolveEffectivePolicyFromRows(
        policyRows,
        existing.legal_entity_id,
        existing.category as HrStaffExpenseCategoryValue,
        existing.work_location_id,
      );
      if (money(existing.amount).gt(money(effectivePolicy.branchManagerMaxApproveVnd))) {
        throw exceedsBranchCap(effectivePolicy.branchManagerMaxApproveVnd);
      }
    }

    const updated = await ctx.trx
      .updateTable('ludy_hr.staff_expense_claim')
      .set({
        status: 'approved',
        reviewed_by: callerUserId,
        reviewed_at: ctx.now,
        decision_note: input.note ?? null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .where('status', '=', 'submitted')
      .returning('id')
      .executeTakeFirst();

    if (!updated) {
      throw invalidClaimState('Trạng thái đề nghị hoàn ứng đã thay đổi, vui lòng thử lại');
    }

    ctx.audit({
      claimId: existing.id,
      employeeId: existing.employee_id,
      workLocationId: existing.work_location_id,
      category: existing.category,
      status: 'approved',
      selfApproved,
      approvedByScope: isOwnerOrAdmin ? 'org' : 'branch',
    });

    return {
      claimId: existing.id,
      status: 'approved',
      selfApproved,
    };
  },
});

export const staffExpenseReject = defineCommand({
  name: 'hr.staff_expense.reject',
  input: zHrStaffExpenseReject,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: { claimId: string }) => ({
    type: 'hr.staff_expense_claim',
    id: input.claimId,
  }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'staff_expense_claim', [
      'status',
      'reviewed_by',
      'reviewed_at',
      'decision_note',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrStaffExpenseActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
    const isOwnerOrAdmin = role === 'owner' || role === 'admin';

    const managedLocations = isOwnerOrAdmin
      ? []
      : await loadManagedLocationSet(ctx.trx, ctx.orgId, callerUserId);
    const managedSet = new Set(managedLocations.map((l) => l.id));
    if (!isOwnerOrAdmin && managedSet.size === 0) {
      throw reviewQueueForbidden();
    }

    // Non-locking pre-read to acquire lockEmployeeErasure BEFORE claim FOR UPDATE (consistent lock ordering).
    const preRead = await ctx.trx
      .selectFrom('ludy_hr.staff_expense_claim')
      .select(['id', 'employee_id', 'work_location_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.claimId)
      .executeTakeFirst();

    if (!preRead) throw claimNotFound();
    if (!isOwnerOrAdmin) {
      if (preRead.work_location_id === null || !managedSet.has(preRead.work_location_id)) {
        throw branchForbidden();
      }
    }

    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.staff_expense_claim')
      .select(['id', 'employee_id', 'work_location_id', 'category', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.claimId)
      .forUpdate()
      .executeTakeFirst();

    if (!existing) throw claimNotFound();
    if (!isOwnerOrAdmin) {
      if (existing.work_location_id === null || !managedSet.has(existing.work_location_id)) {
        throw branchForbidden();
      }
    }
    if (existing.status !== 'submitted') {
      throw invalidClaimState('Chỉ có thể từ chối đề nghị hoàn ứng đang ở trạng thái chờ duyệt');
    }

    const updated = await ctx.trx
      .updateTable('ludy_hr.staff_expense_claim')
      .set({
        status: 'rejected',
        reviewed_by: callerUserId,
        reviewed_at: ctx.now,
        decision_note: input.note ?? null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .where('status', '=', 'submitted')
      .returning('id')
      .executeTakeFirst();

    if (!updated) {
      throw invalidClaimState('Trạng thái đề nghị hoàn ứng đã thay đổi, vui lòng thử lại');
    }

    ctx.audit({
      claimId: existing.id,
      employeeId: existing.employee_id,
      workLocationId: existing.work_location_id,
      category: existing.category,
      status: 'rejected',
      rejectedByScope: isOwnerOrAdmin ? 'org' : 'branch',
    });

    return {
      claimId: existing.id,
      status: 'rejected',
    };
  },
});

// ============================================================================
// Stage 39B Slice 2 (#10651): Single-Shot Payout Settlement, Ly Brief & Vy Watches
// ============================================================================

export const staffExpenseSettlePayroll = defineCommand({
  name: 'hr.staff_expense.settle_payroll',
  input: zHrStaffExpenseSettlePayroll,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { claimId: string }) => ({
    type: 'hr.staff_expense_claim',
    id: input.claimId,
  }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'staff_expense_claim', [
      'settlement_mode',
      'settlement_month',
      'payroll_run_id',
      'finance_proposal_id',
      'settled_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'salary_advance_request', [
      'payroll_run_id',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'salary_advance_installment', [
      'payroll_run_id',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_adjustment_item', [
      'payroll_run_id',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'business_trip_expense', [
      'payroll_run_id',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_line', [...LINE_UPDATE_COLUMNS]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_run', ['updated_at']),
  ],
  handler: async (ctx, input): Promise<HrStaffExpenseSettlePayrollResult> => {
    const preRead = await ctx.trx
      .selectFrom('ludy_hr.staff_expense_claim')
      .select(['id', 'legal_entity_id', 'employee_id', 'expense_on'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.claimId)
      .executeTakeFirst();
    if (!preRead) throw claimNotFound();
    await assertLegalEntityAllowed(ctx, preRead.legal_entity_id);

    const expenseMonth = iso(preRead.expense_on).slice(0, 7);
    const targetMonth = input.settlementMonth ?? expenseMonth;
    if (targetMonth < expenseMonth) {
      throw new DomainError(
        'VALIDATION',
        422,
        'Tháng thanh toán qua lương không được trước tháng phát sinh chi phí',
      );
    }

    // Canonical lock order: payroll run -> employee erasure -> staff expense claim.
    await lockOvertimeRun(ctx.trx, ctx.orgId, preRead.legal_entity_id, targetMonth);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.staff_expense_claim')
      .select([
        'id',
        'legal_entity_id',
        'employee_id',
        'work_location_id',
        'category',
        'expense_on',
        'status',
        'settlement_mode',
        'settlement_month',
        'payroll_run_id',
        'finance_proposal_id',
        'settled_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.claimId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw claimNotFound();
    await assertLegalEntityAllowed(ctx, existing.legal_entity_id);

    const empRecord = await loadActiveEmployeeStatus(ctx.trx, ctx.orgId, existing.employee_id);
    if (!empRecord || empRecord.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã được xóa theo yêu cầu');
    }

    if (existing.status !== 'approved') {
      throw invalidClaimState('Chỉ có thể quyết toán khoản hoàn ứng đã được duyệt');
    }
    if (
      existing.settlement_mode !== null ||
      existing.settled_at !== null ||
      existing.finance_proposal_id !== null ||
      existing.payroll_run_id !== null
    ) {
      throw alreadySettled();
    }

    await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, existing.legal_entity_id, targetMonth);

    const eligibleForPayroll = await peopleOf(
      ctx,
      existing.legal_entity_id,
      targetMonth,
      existing.employee_id,
    );
    if (eligibleForPayroll.length === 0) {
      throw new DomainError(
        'HR_STAFF_EXPENSE_PAYROLL_NOT_SYNCED',
        409,
        'Nhân viên không đủ điều kiện có dòng lương trong tháng thanh toán đã chọn (đã nghỉ việc hoặc chưa có hợp đồng hiệu lực); hãy chọn tháng khác hoặc quyết toán bằng phiếu chi',
      );
    }

    const existingDraftRun = await ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', existing.legal_entity_id)
      .where('month', '=', targetMonth)
      .where('status', '=', 'draft')
      .executeTakeFirst();

    const updated = await ctx.trx
      .updateTable('ludy_hr.staff_expense_claim')
      .set({
        settlement_mode: 'payroll_reimbursement',
        settlement_month: targetMonth,
        payroll_run_id: null,
        finance_proposal_id: null,
        settled_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .where('status', '=', 'approved')
      .where('settlement_mode', 'is', null)
      .where('settled_at', 'is', null)
      .where('finance_proposal_id', 'is', null)
      .returning(['id', 'settled_at'])
      .executeTakeFirst();
    if (!updated) throw alreadySettled();

    const syncRes = await syncEmployeeDraftPayrollStage6b(
      ctx,
      existing.legal_entity_id,
      targetMonth,
      existing.employee_id,
    );
    const skippedByManualOverride = syncRes.skippedFields.includes('expenseReimbursement');
    const payrollSynced =
      !skippedByManualOverride && syncRes.syncedFields.includes('expenseReimbursement');

    const refreshed = await ctx.trx
      .selectFrom('ludy_hr.staff_expense_claim')
      .select(['payroll_run_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .executeTakeFirst();
    const payrollRunId = refreshed?.payroll_run_id ?? null;

    if (existingDraftRun !== undefined && (skippedByManualOverride || payrollRunId === null)) {
      throw new DomainError(
        'HR_STAFF_EXPENSE_PAYROLL_NOT_SYNCED',
        409,
        'Không thể đồng bộ khoản hoàn ứng vào bảng lương nháp (thiếu dòng lương của nhân viên hoặc trường hoàn ứng đang được chỉnh sửa thủ công); hãy kiểm tra bảng lương nháp hoặc quyết toán bằng phiếu chi',
      );
    }

    ctx.audit({
      claimId: existing.id,
      employeeId: existing.employee_id,
      workLocationId: existing.work_location_id,
      category: existing.category,
      settlementMode: 'payroll_reimbursement',
      settlementMonth: targetMonth,
      payrollRunId,
      payrollSynced,
      skippedByManualOverride,
    });

    return {
      claimId: existing.id,
      status: 'approved',
      settlementMode: 'payroll_reimbursement',
      settlementMonth: targetMonth,
      payrollRunId,
      settledAt: isoTimestamp(updated.settled_at) ?? ctx.now.toISOString(),
      payrollSynced,
      skippedByManualOverride,
    };
  },
});

export const staffExpenseSettleVoucher = defineCommand({
  name: 'hr.staff_expense.settle_voucher',
  input: zHrStaffExpenseSettleVoucher,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { claimId: string }) => ({
    type: 'hr.staff_expense_claim',
    id: input.claimId,
  }),
  // Intentionally omits `writes` because this command delegates proposal creation to
  // `ctx.run('kernel.proposal.request', { command: VOUCHER_COMMAND, ... })` across modules.
  handler: async (ctx, input): Promise<HrStaffExpenseSettleVoucherResult> => {
    const preRead = await ctx.trx
      .selectFrom('ludy_hr.staff_expense_claim')
      .select(['id', 'legal_entity_id', 'employee_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.claimId)
      .executeTakeFirst();
    if (!preRead) throw claimNotFound();
    await assertLegalEntityAllowed(ctx, preRead.legal_entity_id);

    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.staff_expense_claim')
      .select([
        'id',
        'legal_entity_id',
        'employee_id',
        'work_location_id',
        'category',
        'expense_on',
        'amount',
        'vendor_name',
        'invoice_number',
        'status',
        'settlement_mode',
        'settlement_month',
        'payroll_run_id',
        'finance_proposal_id',
        'settled_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.claimId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw claimNotFound();
    await assertLegalEntityAllowed(ctx, existing.legal_entity_id);

    const empRecord = await loadActiveEmployeeStatus(ctx.trx, ctx.orgId, existing.employee_id);
    if (!empRecord || empRecord.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã được xóa theo yêu cầu');
    }

    if (existing.status !== 'approved') {
      throw invalidClaimState('Chỉ có thể lập phiếu chi cho khoản hoàn ứng đã được duyệt');
    }
    if (
      existing.settlement_mode !== null ||
      existing.settled_at !== null ||
      existing.finance_proposal_id !== null ||
      existing.payroll_run_id !== null
    ) {
      throw alreadySettled();
    }

    const financeAvailable = !ctx.installed('finance')
      ? false
      : ctx.appEnabled
        ? await ctx.appEnabled('finance')
        : !(
            (
              await ctx.trx
                .selectFrom('ludy_kernel.tenant')
                .select('apps_off')
                .where('org_id', '=', ctx.orgId)
                .executeTakeFirst()
            )?.apps_off ?? []
          ).includes('finance');
    if (!financeAvailable) {
      throw financeUnavailable('MODULE_OFF');
    }

    const empNameRow = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select('display_name')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.employee_id)
      .executeTakeFirst();
    const locLabels = await loadWorkLocationLabels(ctx.trx, ctx.orgId, [existing.work_location_id]);
    const locName = existing.work_location_id ? locLabels.get(existing.work_location_id)?.name : null;

    const voucherType: HrStaffExpenseVoucherType = input.voucherType ?? 'bank_debit';
    const voucherDate = input.voucherDate ?? iso(existing.expense_on);
    const cashAccount = input.cashAccount ?? (voucherType === 'cash_payment' ? '1111' : '1121');
    const expenseAccount = input.expenseAccount ?? '6422';
    const normalizedAmount = normalizeStage6bMoney(existing.amount);
    const categoryLabel = STAFF_EXPENSE_CATEGORY_VI_LABELS[existing.category as HrStaffExpenseCategoryValue];
    const locSuffix = locName ? ` (${locName})` : '';
    const invSuffix = existing.invoice_number ? ` - HĐ ${existing.invoice_number}` : '';
    const voucherDesc = `Hoàn ứng chi phí nhân viên${locSuffix}: ${categoryLabel}${invSuffix}`.slice(0, 300);

    let proposalRes: { proposalId: string };
    try {
      proposalRes = await ctx.run<{ proposalId: string }>('kernel.proposal.request', {
        command: VOUCHER_COMMAND,
        input: {
          type: voucherType,
          date: voucherDate,
          cashAccount,
          ...(empNameRow?.display_name ? { personName: empNameRow.display_name.slice(0, 200) } : {}),
          description: voucherDesc,
          lines: [{ account: expenseAccount, amount: normalizedAmount }],
          legalEntityId: existing.legal_entity_id,
        },
      });
    } catch (error: unknown) {
      if (
        error instanceof DomainError &&
        (error.code === 'MODULE_OFF' ||
          error.code === 'COMMAND_NOT_FOUND' ||
          error.code === 'UNKNOWN_COMMAND' ||
          error.code === 'PROPOSAL_UNKNOWN_COMMAND')
      ) {
        throw financeUnavailable(error.code);
      }
      throw error;
    }

    // Stage 39B-2 (#10651) intentionally ships with zero SQL migrations on top of S39B-1 (#10650),
    // whose `staff_expense_claim_write_guard` trigger enforces single-shot immutability once
    // `settlement_mode = 'finance_voucher'` (matching `business-trip-expenses.ts:1225-1245`).
    // Any future rejected-proposal release flow requires a separate forward migration.
    const updated = await ctx.trx
      .updateTable('ludy_hr.staff_expense_claim')
      .set({
        settlement_mode: 'finance_voucher',
        settlement_month: null,
        payroll_run_id: null,
        finance_proposal_id: proposalRes.proposalId,
        settled_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .where('status', '=', 'approved')
      .where('settlement_mode', 'is', null)
      .where('settled_at', 'is', null)
      .where('payroll_run_id', 'is', null)
      .where('finance_proposal_id', 'is', null)
      .returning(['id', 'settled_at'])
      .executeTakeFirst();
    if (!updated) throw alreadySettled();

    ctx.audit({
      claimId: existing.id,
      employeeId: existing.employee_id,
      workLocationId: existing.work_location_id,
      category: existing.category,
      settlementMode: 'finance_voucher',
      financeProposalId: proposalRes.proposalId,
      voucherType,
    });

    return {
      claimId: existing.id,
      status: 'approved',
      settlementMode: 'finance_voucher',
      financeProposalId: proposalRes.proposalId,
      settledAt: isoTimestamp(updated.settled_at) ?? ctx.now.toISOString(),
      voucherType,
      cashAccount,
      expenseAccount,
    };
  },
});

export interface StaffExpenseSoftCapBucket {
  legalEntityId: string;
  workLocationId: string | null;
  category: HrStaffExpenseCategoryValue;
  spentVnd: string;
  monthlySoftCapVnd: string;
  utilizationPct: string;
  alert: boolean;
  exceeded: boolean;
}

export function computeMonthlySoftCapBuckets(params: {
  claims: ReadonlyArray<{
    legal_entity_id: string;
    work_location_id: string | null;
    category: HrStaffExpenseCategoryValue;
    amount: string;
    status: HrStaffExpenseStatusValue;
  }>;
  policies: readonly RawPolicyRow[];
  scope: 'org' | 'branch';
  managedLocationIds: ReadonlySet<string>;
  filterWorkLocationId?: string | undefined;
}): StaffExpenseSoftCapBucket[] {
  const allActivePolicies = params.policies.filter((p) => p.active);
  const activePolicies = allActivePolicies.filter((p) => p.monthly_soft_cap_vnd !== null);
  if (activePolicies.length === 0) return [];

  const activeClaims = params.claims.filter(
    (c) => c.status === 'submitted' || c.status === 'approved',
  );

  // Index ALL active branch-specific policies (including `monthly_soft_cap_vnd = null` overrides)
  // so an entity-wide cap never re-applies to a branch that explicitly disabled its cap.
  const branchPolicyKeys = new Set<string>();
  for (const p of allActivePolicies) {
    if (p.work_location_id !== null) {
      branchPolicyKeys.add(`${p.legal_entity_id}|${p.work_location_id}|${p.category}`);
    }
  }

  const results: StaffExpenseSoftCapBucket[] = [];
  const evalBucket = (
    legalEntityId: string,
    workLocationId: string | null,
    category: HrStaffExpenseCategoryValue,
    spent: ReturnType<typeof money>,
    capRaw: string,
  ) => {
    const cap = money(capRaw);
    if (cap.lte(0) || spent.lte(0)) return;
    const pct = spent.div(cap).times(100);
    const alert = pct.gte(STAFF_EXPENSE_SOFT_CAP_WARNING_PCT);
    const exceeded = spent.gt(cap);
    results.push({
      legalEntityId,
      workLocationId,
      category,
      spentVnd: normalizeStage6bMoney(spent.toFixed()),
      monthlySoftCapVnd: normalizeStage6bMoney(cap.toFixed()),
      utilizationPct: pct.toDecimalPlaces(1).toFixed(1),
      alert,
      exceeded,
    });
  };

  for (const policy of activePolicies) {
    const capRaw = policy.monthly_soft_cap_vnd;
    if (capRaw === null) continue;

    if (policy.work_location_id !== null) {
      if (params.scope === 'branch' && !params.managedLocationIds.has(policy.work_location_id)) {
        continue;
      }
      if (
        params.filterWorkLocationId !== undefined &&
        policy.work_location_id !== params.filterWorkLocationId
      ) {
        continue;
      }
      let spent = money('0');
      for (const c of activeClaims) {
        if (
          c.legal_entity_id === policy.legal_entity_id &&
          c.work_location_id === policy.work_location_id &&
          c.category === policy.category
        ) {
          spent = spent.plus(money(c.amount));
        }
      }
      evalBucket(policy.legal_entity_id, policy.work_location_id, policy.category, spent, capRaw);
      continue;
    }

    // Entity-wide policy (`work_location_id IS NULL`).
    if (params.scope === 'org' && params.filterWorkLocationId === undefined) {
      let spent = money('0');
      for (const c of activeClaims) {
        if (c.legal_entity_id === policy.legal_entity_id && c.category === policy.category) {
          spent = spent.plus(money(c.amount));
        }
      }
      evalBucket(policy.legal_entity_id, null, policy.category, spent, capRaw);
    } else {
      // Branch scope or single-branch filter: evaluate strictly per allowed branch without leaking org totals.
      const branchIds =
        params.filterWorkLocationId !== undefined
          ? [params.filterWorkLocationId]
          : [...params.managedLocationIds];
      for (const branchId of branchIds) {
        if (branchPolicyKeys.has(`${policy.legal_entity_id}|${branchId}|${policy.category}`)) {
          continue;
        }
        let spent = money('0');
        for (const c of activeClaims) {
          if (
            c.legal_entity_id === policy.legal_entity_id &&
            c.work_location_id === branchId &&
            c.category === policy.category
          ) {
            spent = spent.plus(money(c.amount));
          }
        }
        evalBucket(policy.legal_entity_id, branchId, policy.category, spent, capRaw);
      }
    }
  }

  return results;
}

export interface StaffExpenseWatchesSummary {
  pendingCount: number;
  softCapAlertCount: number;
  softCapExceededCount: number;
}

/**
 * Content-free deterministic counts (`llmCost: 0`) for Vy's `hr.today.actionFeed`.
 * Branch managers strictly see only their active managed branches (zero payroll/salary data).
 */
export async function loadStaffExpenseWatchesForScope(
  ctx: QueryContext,
  todayVn: string,
  opts: {
    isAdmin: boolean;
    managedLocationIds: ReadonlySet<string>;
    legalEntityId?: string | undefined;
  },
): Promise<StaffExpenseWatchesSummary> {
  if (!opts.isAdmin && opts.managedLocationIds.size === 0) {
    return { pendingCount: 0, softCapAlertCount: 0, softCapExceededCount: 0 };
  }

  const month = todayVn.slice(0, 7);
  const range = monthDateRange(month);
  const leSql = opts.legalEntityId
    ? sql<boolean>`(${legalEntityScopeSql('c.legal_entity_id')} AND c.legal_entity_id = ${opts.legalEntityId}::uuid)`
    : legalEntityScopeSql('c.legal_entity_id');
  const policyLeSql = opts.legalEntityId
    ? sql<boolean>`(${legalEntityScopeSql('legal_entity_id')} AND legal_entity_id = ${opts.legalEntityId}::uuid)`
    : legalEntityScopeSql('legal_entity_id');

  let pendingCount = 0;
  if (opts.isAdmin) {
    const pendingRow = await ctx.trx
      .selectFrom('ludy_hr.staff_expense_claim as c')
      .innerJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'c.org_id').onRef('e.id', '=', 'c.employee_id'),
      )
      .select(sql<number>`pg_catalog.count(*)::int`.as('total'))
      .where('c.org_id', '=', ctx.orgId)
      .where('c.status', '=', 'submitted')
      .where('e.erased_at', 'is', null)
      .where(leSql)
      .executeTakeFirst();
    pendingCount = Number(pendingRow?.total ?? 0);
  } else {
    // Branch managers (member role) cannot read other employees from ludy_hr.payroll_employee directly;
    // filter active/non-erased employees via shift_visible_employees to match staffExpenseApprove.
    const pendingRows = await ctx.trx
      .selectFrom('ludy_hr.staff_expense_claim as c')
      .select([
        'c.legal_entity_id',
        'c.employee_id',
        sql<number>`pg_catalog.count(*)::int`.as('total'),
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.status', '=', 'submitted')
      .where('c.work_location_id', 'in', [...opts.managedLocationIds])
      .where(leSql)
      .groupBy(['c.legal_entity_id', 'c.employee_id'])
      .execute();
    if (pendingRows.length > 0) {
      const visibleIds = await loadShiftVisibleEmployeeNames(
        ctx.trx,
        ctx.orgId,
        pendingRows.map((r) => r.legal_entity_id),
      );
      pendingCount = pendingRows.reduce(
        (sum, r) => (visibleIds.has(r.employee_id) ? sum + Number(r.total ?? 0) : sum),
        0,
      );
    }
  }

  // Load all active policies in scope (including `monthly_soft_cap_vnd = null` branch overrides)
  // and only aggregate monthly spend if at least one policy defines a monthly soft cap.
  let policyQuery = ctx.trx
    .selectFrom('ludy_hr.staff_expense_policy')
    .select([
      'id',
      'legal_entity_id',
      'work_location_id',
      'category',
      'monthly_soft_cap_vnd',
      'branch_manager_max_approve_vnd',
      'vat_invoice_threshold_vnd',
      'require_receipt',
      'active',
      'created_at',
      'updated_at',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('active', '=', true)
    .where(policyLeSql);

  if (!opts.isAdmin) {
    policyQuery = policyQuery.where((eb) =>
      eb.or([
        eb('work_location_id', 'in', [...opts.managedLocationIds]),
        eb('work_location_id', 'is', null),
      ]),
    );
  }

  const softCapPolicies = (await policyQuery.limit(200).execute()) as unknown as RawPolicyRow[];
  if (!softCapPolicies.some((p) => p.monthly_soft_cap_vnd !== null)) {
    return { pendingCount, softCapAlertCount: 0, softCapExceededCount: 0 };
  }

  let spendQuery = ctx.trx
    .selectFrom('ludy_hr.staff_expense_claim as c')
    .select([
      'c.legal_entity_id',
      'c.work_location_id',
      'c.category',
      'c.status',
      sql<string>`pg_catalog.sum(c.amount)::text`.as('amount'),
    ])
    .where('c.org_id', '=', ctx.orgId)
    .where('c.status', 'in', ['submitted', 'approved'])
    .where('c.expense_on', '>=', range.start)
    .where('c.expense_on', '<', range.nextStart)
    .where(leSql)
    .groupBy(['c.legal_entity_id', 'c.work_location_id', 'c.category', 'c.status'])
    .limit(1000);

  if (!opts.isAdmin) {
    spendQuery = spendQuery.where('c.work_location_id', 'in', [...opts.managedLocationIds]);
  }

  const spendRows = (await spendQuery.execute()) as unknown as Array<{
    legal_entity_id: string;
    work_location_id: string | null;
    category: HrStaffExpenseCategoryValue;
    status: HrStaffExpenseStatusValue;
    amount: string;
  }>;

  const buckets = computeMonthlySoftCapBuckets({
    claims: spendRows,
    policies: softCapPolicies,
    scope: opts.isAdmin ? 'org' : 'branch',
    managedLocationIds: opts.managedLocationIds,
  });

  let softCapAlertCount = 0;
  let softCapExceededCount = 0;
  for (const b of buckets) {
    if (b.alert) softCapAlertCount += 1;
    if (b.exceeded) softCapExceededCount += 1;
  }

  return { pendingCount, softCapAlertCount, softCapExceededCount };
}

export interface HrStaffExpenseBriefSourceData {
  legalEntityId: string;
  month: string;
  scope: 'org' | 'branch';
  lang: 'vi' | 'en';
  source: {
    month: string;
    scope: 'org' | 'branch';
    summary: {
      claimCount: number;
      submittedCount: number;
      approvedCount: number;
      approvedUnsettledCount: number;
      settledPayrollCount: number;
      settledVoucherCount: number;
      totalSubmittedVnd: string;
      totalApprovedVnd: string;
      duplicateReceiptCount: number;
      softCapAlertCount: number;
      softCapExceededCount: number;
      missingVatCount: number;
    };
    duplicateClaims: Array<{
      employeeAlias: string;
      branchAlias: string | null;
      category: HrStaffExpenseCategoryValue;
      amountVnd: string;
      reasons: HrStaffExpenseDuplicateReason[];
    }>;
    softCapAlerts: Array<{
      branchAlias: string | null;
      category: HrStaffExpenseCategoryValue;
      spentVnd: string;
      monthlySoftCapVnd: string;
      utilizationPct: string;
      exceeded: boolean;
    }>;
    missingVatClaims: Array<{
      employeeAlias: string;
      branchAlias: string | null;
      category: HrStaffExpenseCategoryValue;
      amountVnd: string;
      vatThresholdVnd: string;
    }>;
  };
  forbiddenTerms: string[];
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

export const staffExpenseBriefRead = defineQuery({
  name: 'hr.staff_expense.brief.read',
  input: zHrStaffExpenseBriefAsk,
  access: STAFF_ROLES,
  handler: async (ctx, input): Promise<HrStaffExpenseBriefSourceData> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
    const isOwnerOrAdmin = role === 'owner' || role === 'admin';

    const managedLocations = isOwnerOrAdmin
      ? []
      : await loadManagedLocationSet(ctx.trx, ctx.orgId, callerUserId);
    const managedLocationIds = managedLocations.map((l) => l.id);
    const managedSet = new Set(managedLocationIds);

    if (!isOwnerOrAdmin && managedLocationIds.length === 0) {
      throw reviewQueueForbidden();
    }
    if (!isOwnerOrAdmin && input.workLocationId !== undefined && !managedSet.has(input.workLocationId)) {
      throw branchForbidden();
    }

    let legalEntityId: string;
    if (isOwnerOrAdmin) {
      legalEntityId = await resolveEntity(ctx, input.legalEntityId);
      await assertLegalEntityAllowed(ctx, legalEntityId);
    } else {
      const targetLoc = input.workLocationId
        ? managedLocations.find((l) => l.id === input.workLocationId)
        : managedLocations.find(
            (l) => input.legalEntityId === undefined || l.legal_entity_id === input.legalEntityId,
          );
      if (!targetLoc) throw branchForbidden();
      legalEntityId = targetLoc.legal_entity_id;
      await assertLegalEntityAllowed(ctx, legalEntityId);
    }

    const month = input.month ?? vietnamToday(new Date()).slice(0, 7);
    const range = monthDateRange(month);

    let rawClaims: RawClaimRow[];
    if (isOwnerOrAdmin) {
      let query = ctx.trx
        .selectFrom('ludy_hr.staff_expense_claim as c')
        .leftJoin('ludy_hr.payroll_employee as e', (j) =>
          j.onRef('e.org_id', '=', 'c.org_id').onRef('e.id', '=', 'c.employee_id'),
        )
        .select([
          'c.id',
          'c.legal_entity_id',
          'c.employee_id',
          'e.display_name as employee_name',
          'e.erased_at as employee_erased_at',
          'c.department_id',
          'c.work_location_id',
          'c.category',
          'c.expense_on',
          'c.amount',
          'c.vendor_name',
          'c.invoice_number',
          'c.has_vat_invoice',
          'c.description',
          'c.receipt_filename',
          'c.receipt_mime_type',
          'c.receipt_size_bytes',
          'c.receipt_sha256',
          'c.ocr_suggested',
          'c.status',
          'c.settlement_mode',
          'c.settlement_month',
          'c.payroll_run_id',
          'c.finance_proposal_id',
          'c.settled_at',
          'c.reviewed_by',
          'c.reviewed_at',
          'c.decision_note',
          'c.created_by',
          'c.created_at',
          'c.updated_at',
        ])
        .where('c.org_id', '=', ctx.orgId)
        .where('c.legal_entity_id', '=', legalEntityId)
        .where('c.expense_on', '>=', range.start)
        .where('c.expense_on', '<', range.nextStart)
        .where('c.status', 'in', ['submitted', 'approved'])
        .orderBy('c.expense_on', 'desc')
        .orderBy('c.created_at', 'desc')
        .limit(2001);

      if (input.workLocationId !== undefined) {
        query = query.where('c.work_location_id', '=', input.workLocationId);
      }
      rawClaims = (await query.execute()) as unknown as RawClaimRow[];
    } else {
      let query = ctx.trx
        .selectFrom('ludy_hr.staff_expense_claim as c')
        .select([
          'c.id',
          'c.legal_entity_id',
          'c.employee_id',
          'c.department_id',
          'c.work_location_id',
          'c.category',
          'c.expense_on',
          'c.amount',
          'c.vendor_name',
          'c.invoice_number',
          'c.has_vat_invoice',
          'c.description',
          'c.receipt_filename',
          'c.receipt_mime_type',
          'c.receipt_size_bytes',
          'c.receipt_sha256',
          'c.ocr_suggested',
          'c.status',
          'c.settlement_mode',
          'c.settlement_month',
          'c.payroll_run_id',
          'c.finance_proposal_id',
          'c.settled_at',
          'c.reviewed_by',
          'c.reviewed_at',
          'c.decision_note',
          'c.created_by',
          'c.created_at',
          'c.updated_at',
        ])
        .where('c.org_id', '=', ctx.orgId)
        .where('c.legal_entity_id', '=', legalEntityId)
        .where('c.work_location_id', 'in', managedLocationIds)
        .where('c.expense_on', '>=', range.start)
        .where('c.expense_on', '<', range.nextStart)
        .where('c.status', 'in', ['submitted', 'approved'])
        .orderBy('c.expense_on', 'desc')
        .orderBy('c.created_at', 'desc')
        .limit(2001);

      if (input.workLocationId !== undefined) {
        query = query.where('c.work_location_id', '=', input.workLocationId);
      }
      const claimOnlyRows = (await query.execute()) as unknown as Omit<
        RawClaimRow,
        'employee_name' | 'employee_erased_at'
      >[];
      const nameMap = await loadShiftVisibleEmployeeNames(ctx.trx, ctx.orgId, [legalEntityId]);
      rawClaims = claimOnlyRows.map((r) => ({
        ...r,
        employee_name: nameMap.get(r.employee_id) ?? null,
        employee_erased_at: null,
      }));
    }

    if (rawClaims.length > 2000) {
      throw new DomainError(
        'VALIDATION',
        422,
        'Số lượng khoản chi trong tháng vượt giới hạn tổng hợp 2.000 dòng; vui lòng thu hẹp bộ lọc theo chi nhánh',
      );
    }

    let capSpendQuery = ctx.trx
      .selectFrom('ludy_hr.staff_expense_claim as c')
      .select([
        'c.legal_entity_id',
        'c.work_location_id',
        'c.category',
        'c.status',
        sql<string>`pg_catalog.sum(c.amount)::text`.as('amount'),
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.legal_entity_id', '=', legalEntityId)
      .where('c.expense_on', '>=', range.start)
      .where('c.expense_on', '<', range.nextStart)
      .where('c.status', 'in', ['submitted', 'approved'])
      .groupBy(['c.legal_entity_id', 'c.work_location_id', 'c.category', 'c.status']);
    if (!isOwnerOrAdmin) {
      capSpendQuery = capSpendQuery.where('c.work_location_id', 'in', managedLocationIds);
    }
    if (input.workLocationId !== undefined) {
      capSpendQuery = capSpendQuery.where('c.work_location_id', '=', input.workLocationId);
    }

    const [policyRows, locationLabels, dupMap, gates, capSpendRows] = await Promise.all([
      loadActivePolicyRows(ctx.trx, ctx.orgId, [legalEntityId]),
      loadWorkLocationLabels(ctx.trx, ctx.orgId, [
        ...rawClaims.map((r) => r.work_location_id),
        ...managedLocationIds,
      ]),
      loadCrossTableDuplicateInfos(
        ctx.trx,
        ctx.orgId,
        rawClaims.map((r) => ({
          id: r.id,
          status: r.status,
          vendorName: r.vendor_name,
          invoiceNumber: r.invoice_number,
          amount: r.amount,
          expenseOn: r.expense_on,
          receiptSha256: r.receipt_sha256,
        })),
      ),
      readHrReceiptAiGates(ctx),
      capSpendQuery.execute(),
    ]);

    const sortedEmpIds = [...new Set(rawClaims.map((r) => r.employee_id))].sort();
    const empAliasById = new Map<string, string>();
    for (let i = 0; i < sortedEmpIds.length; i += 1) {
      empAliasById.set(sortedEmpIds[i]!, `E${i + 1}`);
    }

    const scope: 'org' | 'branch' = isOwnerOrAdmin ? 'org' : 'branch';
    // In branch scope, never include other branches' policy work_location_ids in B1..Bn numbering
    // so a branch manager cannot infer the count or order of branches outside their scope.
    const allLocIds = [
      ...new Set(
        [
          ...rawClaims.map((r) => r.work_location_id),
          ...(scope === 'org' ? policyRows.map((p) => p.work_location_id) : []),
          ...managedLocationIds,
        ].filter((id): id is string => id !== null),
      ),
    ].sort();
    const branchAliasById = new Map<string, string>();
    for (let i = 0; i < allLocIds.length; i += 1) {
      branchAliasById.set(allLocIds[i]!, `B${i + 1}`);
    }

    const softCapBuckets = computeMonthlySoftCapBuckets({
      claims: capSpendRows.map((r) => ({
        legal_entity_id: r.legal_entity_id,
        work_location_id: r.work_location_id,
        category: r.category,
        status: r.status,
        amount: r.amount ?? '0',
      })),
      policies: policyRows,
      scope,
      managedLocationIds: managedSet,
      filterWorkLocationId: input.workLocationId,
    });
    const alertedBuckets = softCapBuckets.filter((b) => b.alert);

    let submittedCount = 0;
    let approvedCount = 0;
    let approvedUnsettledCount = 0;
    let settledPayrollCount = 0;
    let settledVoucherCount = 0;
    let totalSubmitted = money('0');
    let totalApproved = money('0');

    const duplicateClaims: HrStaffExpenseBriefSourceData['source']['duplicateClaims'] = [];
    const missingVatClaims: HrStaffExpenseBriefSourceData['source']['missingVatClaims'] = [];
    const forbiddenSet = new Set<string>();

    const addForbidden = (val: string | null | undefined) => {
      if (typeof val !== 'string') return;
      const trimmed = val.trim();
      if (trimmed.length >= 2) forbiddenSet.add(trimmed);
    };

    for (const loc of locationLabels.values()) {
      addForbidden(loc.name);
      addForbidden(loc.code);
    }

    for (const row of rawClaims) {
      addForbidden(row.employee_name);
      addForbidden(row.vendor_name);
      addForbidden(row.invoice_number);
      addForbidden(row.description);

      const amtNorm = normalizeStage6bMoney(row.amount);
      const amt = money(amtNorm);
      if (row.status === 'submitted') {
        submittedCount += 1;
        totalSubmitted = totalSubmitted.plus(amt);
      } else if (row.status === 'approved') {
        approvedCount += 1;
        totalApproved = totalApproved.plus(amt);
        if (row.settlement_mode === 'payroll_reimbursement') {
          settledPayrollCount += 1;
        } else if (row.settlement_mode === 'finance_voucher') {
          settledVoucherCount += 1;
        } else {
          approvedUnsettledCount += 1;
        }
      }

      const empAlias = empAliasById.get(row.employee_id) ?? 'E1';
      const branchAlias = row.work_location_id ? (branchAliasById.get(row.work_location_id) ?? null) : null;

      const dup = dupMap.get(row.id) ?? NO_DUPLICATE_INFO;
      if (dup.duplicateWarning) {
        duplicateClaims.push({
          employeeAlias: empAlias,
          branchAlias,
          category: row.category,
          amountVnd: amtNorm,
          reasons: dup.duplicateReasons,
        });
      }

      const effectivePolicy = resolveEffectivePolicyFromRows(
        policyRows,
        row.legal_entity_id,
        row.category,
        row.work_location_id,
      );
      const hasInvoiceNumber = (row.invoice_number ?? '').trim().length > 0;
      if (
        (!row.has_vat_invoice || !hasInvoiceNumber) &&
        amt.gte(money(effectivePolicy.vatInvoiceThresholdVnd))
      ) {
        missingVatClaims.push({
          employeeAlias: empAlias,
          branchAlias,
          category: row.category,
          amountVnd: amtNorm,
          vatThresholdVnd: effectivePolicy.vatInvoiceThresholdVnd,
        });
      }
    }

    const softCapAlerts: HrStaffExpenseBriefSourceData['source']['softCapAlerts'] = alertedBuckets.map(
      (b) => ({
        branchAlias: b.workLocationId ? (branchAliasById.get(b.workLocationId) ?? null) : null,
        category: b.category,
        spentVnd: b.spentVnd,
        monthlySoftCapVnd: b.monthlySoftCapVnd,
        utilizationPct: b.utilizationPct,
        exceeded: b.exceeded,
      }),
    );

    const softCapExceededCount = alertedBuckets.filter((b) => b.exceeded).length;

    return {
      legalEntityId,
      month,
      scope,
      lang: input.lang,
      source: {
        month,
        scope,
        summary: {
          claimCount: rawClaims.length,
          submittedCount,
          approvedCount,
          approvedUnsettledCount,
          settledPayrollCount,
          settledVoucherCount,
          totalSubmittedVnd: normalizeStage6bMoney(totalSubmitted.toFixed()),
          totalApprovedVnd: normalizeStage6bMoney(totalApproved.toFixed()),
          duplicateReceiptCount: duplicateClaims.length,
          softCapAlertCount: softCapAlerts.length,
          softCapExceededCount,
          missingVatCount: missingVatClaims.length,
        },
        duplicateClaims,
        softCapAlerts,
        missingVatClaims,
      },
      forbiddenTerms: [...forbiddenSet].slice(0, 300),
      aiStopped: gates.aiStopped,
      aiBudgetSpent: gates.aiBudgetSpent,
    };
  },
});

export const staffExpenseBriefAudit = defineCommand({
  name: 'hr.staff_expense.brief.audit',
  input: zHrStaffExpenseBriefAuditInput,
  risk: 'R0',
  sideEffect: 'none',
  access: STAFF_ROLES,
  writes: [],
  handler: async (ctx, input): Promise<{ ok: true }> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
    const isOwnerOrAdmin = role === 'owner' || role === 'admin';
    if (!isOwnerOrAdmin) {
      const managedLocations = await loadManagedLocationSet(ctx.trx, ctx.orgId, callerUserId);
      if (managedLocations.length === 0) {
        throw reviewQueueForbidden();
      }
    }
    await assertLegalEntityAllowed(ctx, input.legalEntityId);
    ctx.audit({
      legalEntityId: input.legalEntityId,
      month: input.month,
      scope: input.scope,
      checkCount: input.checkCount,
      aiReason: input.aiReason,
    });
    return { ok: true };
  },
});

export const staffExpenseBriefAiStatus = defineQuery({
  name: 'hr.staff_expense.brief.ai_status',
  input: zHrStaffExpenseBriefAiStatusAsk,
  access: STAFF_ROLES,
  handler: async (ctx): Promise<{ aiStopped: boolean }> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
    const isOwnerOrAdmin = role === 'owner' || role === 'admin';
    if (!isOwnerOrAdmin) {
      const managedLocations = await loadManagedLocationSet(ctx.trx, ctx.orgId, callerUserId);
      if (managedLocations.length === 0) {
        throw reviewQueueForbidden();
      }
    }
    const gates = await readHrReceiptAiGates(ctx);
    return { aiStopped: gates.aiStopped };
  },
});

export const hrStaffExpenseCommands = [
  staffExpensePolicyUpsert,
  staffExpensePolicyArchive,
  selfStaffExpenseSubmit,
  selfStaffExpenseUpdateDraft,
  selfStaffExpenseSubmitDraft,
  selfStaffExpenseCancel,
  selfStaffExpenseOcrAudit,
  staffExpenseApprove,
  staffExpenseReject,
  staffExpenseSettlePayroll,
  staffExpenseSettleVoucher,
  staffExpenseBriefAudit,
];

export const hrStaffExpenseQueries = [
  staffExpensePolicyList,
  selfStaffExpenseList,
  selfStaffExpenseCheckDuplicate,
  selfStaffExpenseOcrAuthorize,
  staffExpenseList,
  staffExpenseBriefRead,
  staffExpenseBriefAiStatus,
];
