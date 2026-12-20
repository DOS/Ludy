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
  tableWrite,
  zHrSelfStaffExpenseDuplicateCheck,
  zHrSelfStaffExpenseList,
  zHrSelfStaffExpenseSubmit,
  zHrSelfStaffExpenseUpdateDraft,
  zHrStaffExpenseApprove,
  zHrStaffExpenseList,
  zHrStaffExpenseOcrAuditInput,
  zHrStaffExpenseOcrAuthorizeInput,
  zHrStaffExpensePolicyList,
  zHrStaffExpensePolicyRef,
  zHrStaffExpensePolicyUpsert,
  zHrStaffExpenseRef,
  zHrStaffExpenseReject,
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
  type HrStaffExpenseSettlementModeValue,
  type HrStaffExpenseStatusValue,
  type HrStaffExpenseTotals,
  type HrStaffExpenseView,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import {
  MANAGERS,
  assertLegalEntityAllowed,
  lockEmployeeErasure,
  resolveEntity,
  resolveWorkLocation,
  userOf,
} from './employees.ts';
import { STAFF_ROLES, resolveSelfEmployee, selfNotLinked } from './leave-requests.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso } from './payroll-dates.ts';
import {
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

interface RawPolicyRow {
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

interface RawClaimRow {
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

interface DuplicateInfo {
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

function resolveEffectivePolicyFromRows(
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

async function loadActivePolicyRows(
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

async function loadCrossTableDuplicateInfos(
  trx: Trx,
  orgId: string,
  targets: readonly DuplicateCandidate[],
  options: { employeeId?: string | undefined } = {},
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
      WHERE c.org_id = ${orgId}::uuid
        AND c.status IN ('draft', 'submitted', 'approved')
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
      WHERE b.org_id = ${orgId}::uuid
        AND b.status IN ('draft', 'submitted', 'approved')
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

function monthDateRange(ym: string): { start: string; nextStart: string } {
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
];

export const hrStaffExpenseQueries = [
  staffExpensePolicyList,
  selfStaffExpenseList,
  selfStaffExpenseCheckDuplicate,
  selfStaffExpenseOcrAuthorize,
  staffExpenseList,
];
