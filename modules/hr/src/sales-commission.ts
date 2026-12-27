// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 39C S39C-1 (#10855, docs/plan/payroll.md section 40):
// Sales commission plans (flat %, progressive marginal tiers, quota attainment),
// zero-setup VN SME presets, manual statement CRUD/approval with L1 department-manager
// scoping, anti-self-approval (sole-owner OPC exception), and rep self-service queries.
import { sql } from 'kysely';
import {
  CRM_SALES_ORDER_COMMISSION_FACTS_MAX,
  HR_ERASED_NAME,
  SALES_ORDER_PERIOD_ACTIVITY_MAX,
  SALES_ORDER_SETTLEMENT_ORDERS_MAX,
  SIGNAL_PARTIAL_VIEW_CODE,
  tableWrite,
  vietnamToday,
  zHrCommissionBriefAiStatusAsk,
  zHrCommissionBriefAsk,
  zHrCommissionBriefAuditInput,
  zHrCommissionClawbackCreate,
  zHrCommissionClawbackScan,
  zHrCommissionPlanList,
  zHrCommissionPlanRef,
  zHrCommissionPlanUpsert,
  zHrCommissionStatementApprove,
  zHrCommissionStatementCreateManual,
  zHrCommissionStatementGenerate,
  zHrCommissionStatementList,
  zHrCommissionStatementPreview,
  zHrCommissionStatementRef,
  zHrCommissionStatementReject,
  zHrCommissionSyncPayroll,
  zHrSelfCommissionStatementList,
  type HrCommissionClawbackCandidate,
  type HrCommissionClawbackCreateResult,
  type HrCommissionClawbackScanResult,
  type HrCommissionFallbackMode,
  type HrCommissionLineKindValue,
  type HrCommissionLineStatusValue,
  type HrCommissionPlanActionResult,
  type HrCommissionPlanListResult,
  type HrCommissionPlanView,
  type HrCommissionPresetKindValue,
  type HrCommissionPresetView,
  type HrCommissionPreviewLine,
  type HrCommissionPreviewSkipReason,
  type HrCommissionRecognitionBasisValue,
  type HrCommissionRevenueBasisValue,
  type HrCommissionSettlementStateValue,
  type HrCommissionSourceKindValue,
  type HrCommissionStatementActionResult,
  type HrCommissionStatementGenerateResult,
  type HrCommissionStatementLineView,
  type HrCommissionStatementListResult,
  type HrCommissionStatementPreviewResult,
  type HrCommissionStatementSummary,
  type HrCommissionSyncPayrollResult,
  type HrCommissionTier,
  type HrSelfCommissionStatementListResult,
  type SalesOrderCommissionFact,
  type SalesOrderCommissionFactsResult,
  type SalesOrderPeriodActivity,
  type SalesOrderSettlement,
  type SalesOrderSettlementItem,
  type SalesTargetProgress,
} from '@ludy/kernel-contract';
import {
  VN_SME_COMMISSION_PRESETS,
  calculateCommissionClawback,
  calculateNetPayrollCommission,
  calculateSalesCommission,
  money,
  toMoney,
  validateCommissionPlanRule,
  type CommissionTier,
} from '@ludy/l10n-vn';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import {
  MANAGERS,
  assertLegalEntityAllowed,
  legalEntityScopeSql,
  lockEmployeeErasure,
  resolveEntity,
  userOf,
} from './employees.ts';
import { STAFF_ROLES, resolveSelfEmployee, selfNotLinked } from './leave-requests.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso, previousMonth } from './payroll-dates.ts';
import {
  LINE_UPDATE_COLUMNS,
  lockOvertimeRun,
  syncDraftPayrollCommissionsForRun,
} from './payroll-run.ts';
import {
  assertDraftOrNoPayrollRun,
  assertStage6bNotSelfApprover,
  isoTimestamp,
  loadActiveEmployeeStatus,
  loadDepartmentNameMap,
  loadLockedPayrollMonths,
  loadManagedDepartmentSet,
  normalizeStage6bMoney,
  requireStage6bRole,
} from './stage6b-shared.ts';

type Trx = QueryContext['trx'];

const ZERO = money('0');
const MAX_QUOTA_ATTAINMENT_PCT = money('99999.99');

const planNotFound = () =>
  new DomainError('HR_COMMISSION_PLAN_NOT_FOUND', 404, 'Không tìm thấy chính sách hoa hồng này');

const planInvalidRule = (detail: string) =>
  new DomainError(
    'HR_COMMISSION_PLAN_INVALID_RULE',
    422,
    `Cấu hình tỷ lệ hoặc bậc thang hoa hồng không hợp lệ: ${detail}`,
  );

const planScopeConflict = () =>
  new DomainError(
    'HR_COMMISSION_PLAN_SCOPE_CONFLICT',
    409,
    'Phạm vi pháp nhân, phòng ban hoặc nhân viên này đã có một chính sách hoa hồng đang áp dụng',
  );

const planDepartmentInvalid = () =>
  new DomainError(
    'HR_COMMISSION_PLAN_DEPARTMENT_INVALID',
    422,
    'Phòng ban áp dụng không tồn tại, đã lưu trữ hoặc không thuộc pháp nhân này',
  );

const planDatesInvalid = () =>
  new DomainError(
    'HR_COMMISSION_PLAN_DATES_INVALID',
    422,
    'Ngày kết thúc hiệu lực phải bằng hoặc sau ngày bắt đầu hiệu lực',
  );

const lineNotFound = () =>
  new DomainError('HR_COMMISSION_LINE_NOT_FOUND', 404, 'Không tìm thấy dòng sao kê hoa hồng này');

const invalidLineState = (msg: string) =>
  new DomainError('HR_COMMISSION_INVALID_STATE', 409, msg);

const employeeInactive = () =>
  new DomainError(
    'HR_COMMISSION_EMPLOYEE_INACTIVE',
    409,
    'Nhân viên đã nghỉ việc hoặc đã bị xóa dữ liệu cá nhân nên không thể tạo hoặc duyệt hoa hồng',
  );

const clawbackSourceInvalid = () =>
  new DomainError(
    'HR_COMMISSION_CLAWBACK_SOURCE_INVALID',
    409,
    'Dòng hoa hồng gốc để hoàn trừ không tồn tại, không cùng nhân viên hoặc chưa ở trạng thái đã duyệt',
  );

const duplicateLine = () =>
  new DomainError(
    'HR_COMMISSION_DUPLICATE_LINE',
    409,
    'Dòng hoa hồng hoặc hoàn trừ tương ứng đã tồn tại trong kỳ và đang hoạt động',
  );

const departmentForbidden = () =>
  new DomainError(
    'HR_COMMISSION_DEPARTMENT_FORBIDDEN',
    403,
    'Quản lý phòng ban chỉ được xem và duyệt hoa hồng của nhân viên thuộc phòng ban mình phụ trách',
  );

const amountInvalid = (msg: string) =>
  new DomainError('HR_COMMISSION_AMOUNT_INVALID', 422, msg);

const statementQueueForbidden = () =>
  new DomainError(
    'FORBIDDEN',
    403,
    'Chỉ chủ doanh nghiệp, quản trị viên hoặc quản lý phòng ban mới được truy cập bảng kê hoa hồng',
  );

interface RawCommissionPlanRow {
  id: string;
  legal_entity_id: string;
  name: string;
  preset_kind: HrCommissionPresetKindValue;
  recognition_basis: HrCommissionRecognitionBasisValue;
  revenue_basis: HrCommissionRevenueBasisValue;
  flat_rate_pct: string | null;
  tiers_json: unknown;
  default_clawback_enabled: boolean;
  department_id: string | null;
  employee_id: string | null;
  is_default: boolean;
  active: boolean;
  effective_from: Date | string | null;
  effective_to: Date | string | null;
  note: string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RawCommissionLineRow {
  id: string;
  legal_entity_id: string;
  period_month: string;
  employee_id: string;
  plan_id: string | null;
  department_id: string | null;
  line_kind: HrCommissionLineKindValue;
  source_kind: HrCommissionSourceKindValue;
  source_order_id: string | null;
  source_order_number: string | null;
  source_deal_id: string | null;
  order_date: Date | string | null;
  settlement_state: HrCommissionSettlementStateValue;
  split_pct: string;
  eligible_revenue_vnd: string;
  quota_target_vnd: string | null;
  quota_attainment_pct: string | null;
  effective_rate_pct: string;
  commission_amount_vnd: string;
  clawback_of_line_id: string | null;
  status: HrCommissionLineStatusValue;
  note: string | null;
  decision_note: string | null;
  reviewed_by: string | null;
  reviewed_at: Date | string | null;
  cancelled_by: string | null;
  payroll_run_id: string | null;
  synced_at: Date | string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function isPgUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === '23505'
  );
}

function parseTiersJson(raw: unknown): HrCommissionTier[] {
  if (!Array.isArray(raw)) return [];
  const tiers: HrCommissionTier[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.minVnd === 'string' && typeof obj.ratePct === 'string') {
      tiers.push({
        minVnd: obj.minVnd,
        maxVnd: typeof obj.maxVnd === 'string' ? obj.maxVnd : null,
        ratePct: obj.ratePct,
      });
    } else if (typeof obj.minAttainmentPct === 'string' && typeof obj.ratePct === 'string') {
      tiers.push({
        minAttainmentPct: obj.minAttainmentPct,
        maxAttainmentPct: typeof obj.maxAttainmentPct === 'string' ? obj.maxAttainmentPct : null,
        ratePct: obj.ratePct,
      });
    }
  }
  return tiers;
}

function toPresetViews(): HrCommissionPresetView[] {
  return VN_SME_COMMISSION_PRESETS.map((p) => ({
    code: p.code,
    nameVi: p.nameVi,
    nameEn: p.nameEn,
    presetKind: p.presetKind,
    recognitionBasis: p.recognitionBasis,
    revenueBasis: p.revenueBasis,
    flatRatePct: p.flatRatePct,
    tiers: p.tiers.map((t) => ({ ...t })) as HrCommissionTier[],
    defaultClawbackEnabled: p.defaultClawbackEnabled,
  }));
}

function toPlanView(
  row: RawCommissionPlanRow,
  deptNames: Map<string, { name: string }>,
  empNames: Map<string, string>,
): HrCommissionPlanView {
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    name: row.name,
    presetKind: row.preset_kind,
    recognitionBasis: row.recognition_basis,
    revenueBasis: row.revenue_basis,
    flatRatePct: row.flat_rate_pct,
    tiers: parseTiersJson(row.tiers_json),
    defaultClawbackEnabled: row.default_clawback_enabled,
    departmentId: row.department_id,
    departmentName: row.department_id ? (deptNames.get(row.department_id)?.name ?? null) : null,
    employeeId: row.employee_id,
    employeeName: row.employee_id ? (empNames.get(row.employee_id) ?? null) : null,
    isDefault: row.is_default,
    active: row.active,
    effectiveFrom: row.effective_from === null ? null : iso(row.effective_from),
    effectiveTo: row.effective_to === null ? null : iso(row.effective_to),
    note: row.note,
    createdBy: row.created_by,
    createdAt: isoTimestamp(row.created_at)!,
    updatedAt: isoTimestamp(row.updated_at)!,
  };
}

function toLineView(
  row: RawCommissionLineRow,
  empNames: Map<string, string>,
  deptNames: Map<string, { name: string }>,
  planNames: Map<string, string>,
): HrCommissionStatementLineView {
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    periodMonth: row.period_month,
    employeeId: row.employee_id,
    employeeName: empNames.get(row.employee_id) ?? null,
    departmentId: row.department_id,
    departmentName: row.department_id ? (deptNames.get(row.department_id)?.name ?? null) : null,
    planId: row.plan_id,
    planName: row.plan_id ? (planNames.get(row.plan_id) ?? null) : null,
    lineKind: row.line_kind,
    sourceKind: row.source_kind,
    sourceOrderId: row.source_order_id,
    sourceOrderNumber: row.source_order_number,
    sourceDealId: row.source_deal_id,
    orderDate: row.order_date === null ? null : iso(row.order_date),
    settlementState: row.settlement_state,
    splitPct: row.split_pct,
    eligibleRevenueVnd: row.eligible_revenue_vnd,
    quotaTargetVnd: row.quota_target_vnd,
    quotaAttainmentPct: row.quota_attainment_pct,
    effectiveRatePct: row.effective_rate_pct,
    commissionAmountVnd: row.commission_amount_vnd,
    clawbackOfLineId: row.clawback_of_line_id,
    status: row.status,
    note: row.note,
    decisionNote: row.decision_note,
    reviewedBy: row.reviewed_by,
    reviewedAt: isoTimestamp(row.reviewed_at),
    payrollRunId: row.payroll_run_id,
    syncedAt: isoTimestamp(row.synced_at),
    createdBy: row.created_by,
    createdAt: isoTimestamp(row.created_at)!,
    updatedAt: isoTimestamp(row.updated_at)!,
  };
}

type StatementSummaryBucketRow = {
  employee_id: string;
  period_month: string;
  draft_count: number;
  approved_count: number;
  rejected_count: number;
  cancelled_count: number;
  synced_count: number;
  unsynced_approved_count: number;
  eligible_revenue_vnd: string;
  approved_pos_vnd: string;
  approved_neg_vnd: string;
};

function computeStatementSummaryFromBuckets(
  buckets: readonly StatementSummaryBucketRow[],
): HrCommissionStatementSummary {
  let draftCount = 0;
  let approvedCount = 0;
  let rejectedCount = 0;
  let cancelledCount = 0;
  let syncedCount = 0;
  let unsyncedApprovedCount = 0;
  let eligibleRevenue = ZERO;
  let grossCommission = ZERO;
  let totalClawback = ZERO;
  let rawNet = ZERO;
  let payableCommission = ZERO;
  let carryoverClawback = ZERO;
  let art102FloorApplied = false;

  // Vietnam Labor Code Art. 102 zero-VND floor applies strictly per (employee_id, period_month)
  // across ALL matching rows (before pagination limit) so one rep's excess clawback never
  // offsets another rep's or another period's commission.
  for (const b of buckets) {
    draftCount += b.draft_count;
    approvedCount += b.approved_count;
    rejectedCount += b.rejected_count;
    cancelledCount += b.cancelled_count;
    syncedCount += b.synced_count;
    unsyncedApprovedCount += b.unsynced_approved_count;
    eligibleRevenue = eligibleRevenue.plus(money(b.eligible_revenue_vnd));

    if (b.approved_count > 0) {
      const bucketLines: Array<{ commissionAmountVnd: string }> = [];
      if (!money(b.approved_pos_vnd).isZero()) {
        bucketLines.push({ commissionAmountVnd: b.approved_pos_vnd });
      }
      if (!money(b.approved_neg_vnd).isZero()) {
        bucketLines.push({ commissionAmountVnd: b.approved_neg_vnd });
      }
      const net = calculateNetPayrollCommission(bucketLines);
      grossCommission = grossCommission.plus(money(net.grossCommissionVnd));
      totalClawback = totalClawback.plus(money(net.totalClawbackVnd));
      rawNet = rawNet.plus(money(net.rawNetVnd));
      payableCommission = payableCommission.plus(money(net.payableCommissionVnd));
      carryoverClawback = carryoverClawback.plus(money(net.carryoverClawbackVnd));
      if (net.art102FloorApplied) art102FloorApplied = true;
    }
  }

  const fmtInt = (d: ReturnType<typeof money>): string => (d.isZero() ? '0' : d.toFixed(0));

  return {
    draftCount,
    approvedCount,
    rejectedCount,
    cancelledCount,
    syncedCount,
    unsyncedApprovedCount,
    eligibleRevenueVnd: eligibleRevenue.isZero() ? '0' : toMoney(eligibleRevenue),
    grossCommissionVnd: fmtInt(grossCommission),
    totalClawbackVnd: fmtInt(totalClawback),
    rawNetVnd: fmtInt(rawNet),
    payableCommissionVnd: fmtInt(payableCommission),
    carryoverClawbackVnd: fmtInt(carryoverClawback),
    art102FloorApplied,
  };
}

function isPgLaterLineError(err: unknown): boolean {
  return err instanceof Error && err.message.includes('HR_COMMISSION_LATER_LINE_EXISTS');
}

const laterLineExists = () =>
  invalidLineState(
    'Không thể từ chối hoặc hủy dòng hoa hồng cũ hơn khi đã có dòng hoa hồng tạo sau trong cùng kỳ; hãy xử lý dòng mới hơn trước để bảo toàn bậc thang lũy tiến',
  );

async function hasOtherEligibleL1Reviewer(
  trx: Trx,
  orgId: string,
  departmentId: string | null,
  employeeId: string,
  createdByForApprove: string | null,
  callerUserId: string,
): Promise<boolean> {
  if (!departmentId) return false;
  const emp = await trx
    .selectFrom('ludy_hr.payroll_employee')
    .select(['user_id', 'department_id'])
    .where('org_id', '=', orgId)
    .where('id', '=', employeeId)
    .executeTakeFirst();
  if (!emp || emp.department_id !== departmentId) return false;

  const dept = await trx
    .selectFrom('ludy_hr.department')
    .select(['manager_user_id', 'archived_at'])
    .where('org_id', '=', orgId)
    .where('id', '=', departmentId)
    .executeTakeFirst();
  if (!dept || dept.archived_at !== null || !dept.manager_user_id) return false;
  if (dept.manager_user_id === callerUserId) return false;
  if (emp.user_id !== null && dept.manager_user_id === emp.user_id) return false;
  if (createdByForApprove !== null && dept.manager_user_id === createdByForApprove) return false;

  const member = await trx
    .selectFrom('ludy_kernel.tenant_member')
    .select('role')
    .where('org_id', '=', orgId)
    .where('user_id', '=', dept.manager_user_id)
    .where('role', 'in', ['owner', 'admin', 'member'])
    .executeTakeFirst();
  return Boolean(member);
}

async function loadEmployeeDisplayNamesForCaller(
  trx: Trx,
  orgId: string,
  legalEntityIds: readonly string[],
  employeeIds: readonly string[],
  isOwnerOrAdmin: boolean,
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (employeeIds.length === 0) return map;

  if (isOwnerOrAdmin) {
    const rows = await trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'display_name', 'erased_at'])
      .where('org_id', '=', orgId)
      .where('id', 'in', [...employeeIds])
      .execute();
    for (const r of rows) {
      map.set(r.id, r.erased_at ? HR_ERASED_NAME : r.display_name);
    }
    return map;
  }

  // L1 department managers must NEVER read payroll_employee directly (zero salary exposure);
  // enrich names strictly via the whitelisted shift_visible_employees helper.
  const uniqueLeIds = [...new Set(legalEntityIds)];
  for (const leId of uniqueLeIds) {
    const res = await sql<{ id: string; display_name: string }>`
      SELECT id, display_name
        FROM ludy_hr.shift_visible_employees(${orgId}::uuid, ${leId}::uuid)
    `.execute(trx);
    for (const r of res.rows) {
      map.set(r.id, r.display_name);
    }
  }
  return map;
}

async function loadPlanNameMap(
  trx: Trx,
  orgId: string,
  planIds: readonly string[],
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (planIds.length === 0) return map;
  const rows = await trx
    .selectFrom('ludy_hr.commission_plan')
    .select(['id', 'name'])
    .where('org_id', '=', orgId)
    .where('id', 'in', [...planIds])
    .execute();
  for (const r of rows) {
    map.set(r.id, r.name);
  }
  return map;
}

async function lockAndVerifyActiveEmployeeForReviewer(
  trx: Trx,
  orgId: string,
  employeeId: string,
  expectedDepartmentId: string | null,
  isOwnerOrAdmin: boolean,
): Promise<void> {
  await lockEmployeeErasure(trx, orgId, employeeId);
  if (isOwnerOrAdmin) {
    const emp = await loadActiveEmployeeStatus(trx, orgId, employeeId);
    if (!emp || emp.erased_at !== null || emp.status !== 'active') {
      throw employeeInactive();
    }
    return;
  }
  const res = await sql<{ status: string; is_erased: boolean; department_id: string | null }>`
    SELECT status, is_erased, department_id
      FROM ludy_hr.lock_shift_employee_active(${orgId}::uuid, ${employeeId}::uuid)
  `.execute(trx);
  const row = res.rows[0];
  if (!row) {
    throw departmentForbidden();
  }
  if (row.department_id !== expectedDepartmentId) {
    throw departmentForbidden();
  }
  if (row.is_erased || row.status !== 'active') {
    throw employeeInactive();
  }
}

async function verifyL1CurrentDepartmentForReject(
  trx: Trx,
  orgId: string,
  employeeId: string,
  expectedDepartmentId: string | null,
): Promise<void> {
  const res = await sql<{ department_id: string | null }>`
    SELECT department_id
      FROM ludy_hr.lock_shift_employee_active(${orgId}::uuid, ${employeeId}::uuid)
  `.execute(trx);
  const row = res.rows[0];
  if (!row || row.department_id !== expectedDepartmentId) {
    throw departmentForbidden();
  }
}

function isPlanEffectiveOn(
  plan: Pick<RawCommissionPlanRow, 'effective_from' | 'effective_to'>,
  refDate: string,
): boolean {
  const from = plan.effective_from === null ? null : iso(plan.effective_from);
  const to = plan.effective_to === null ? null : iso(plan.effective_to);
  if (from !== null && from > refDate) return false;
  if (to !== null && to < refDate) return false;
  return true;
}

function planAppliesToEmployee(
  plan: Pick<RawCommissionPlanRow, 'employee_id' | 'department_id'>,
  employeeId: string,
  departmentId: string | null,
): boolean {
  if (plan.employee_id !== null) {
    return plan.employee_id === employeeId;
  }
  if (plan.department_id !== null) {
    return departmentId !== null && plan.department_id === departmentId;
  }
  return true;
}

function clampQuotaAttainmentPct(pct: string | null): string | null {
  if (pct === null) return null;
  const dec = money(pct);
  if (dec.greaterThan(MAX_QUOTA_ATTAINMENT_PCT)) {
    return '99999.99';
  }
  return pct;
}

async function lockCommissionEmployeePeriod(
  trx: Trx,
  orgId: string,
  employeeId: string,
  periodMonth: string,
): Promise<void> {
  const key = `${orgId}:${employeeId}:${periodMonth}`;
  await sql`
    SELECT pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtext('hr_commission_period'),
      pg_catalog.hashtext(${key})
    )
  `.execute(trx);
}

async function lockCommissionEntityGenerate(
  trx: Trx,
  orgId: string,
  legalEntityId: string,
): Promise<void> {
  const key = `${orgId}:${legalEntityId}`;
  await sql`
    SELECT pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtext('hr_commission_generate'),
      pg_catalog.hashtext(${key})
    )
  `.execute(trx);
}

async function assertNoLaterCommissionLine(
  trx: Trx,
  orgId: string,
  legalEntityId: string,
  existing: {
    id: string;
    employee_id: string;
    period_month: string;
  },
): Promise<void> {
  // Compare created_at in SQL against the target row to preserve full PostgreSQL microsecond precision.
  const later = await sql<{ id: string }>`
    SELECT later.id
      FROM ludy_hr.commission_statement_line target
      JOIN ludy_hr.commission_statement_line later
        ON later.org_id = target.org_id
       AND later.legal_entity_id = target.legal_entity_id
       AND later.employee_id = target.employee_id
       AND later.period_month = target.period_month
       AND later.line_kind = 'commission'
       AND later.status IN ('draft', 'approved')
       AND later.id <> target.id
       AND (
         later.created_at > target.created_at
         OR (later.created_at = target.created_at AND later.id > target.id)
       )
     WHERE target.org_id = ${orgId}
       AND target.legal_entity_id = ${legalEntityId}
       AND target.id = ${existing.id}
     LIMIT 1
  `.execute(trx);
  if (later.rows.length > 0) {
    throw laterLineExists();
  }
}

async function resolveApplicableActivePlan(
  trx: Trx,
  orgId: string,
  legalEntityId: string,
  employeeId: string,
  departmentId: string | null,
  refDate: string,
): Promise<RawCommissionPlanRow | null> {
  const rawCandidates = await trx
    .selectFrom('ludy_hr.commission_plan')
    .selectAll()
    .where('org_id', '=', orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('active', '=', true)
    .where((eb) => {
      const orClauses = [
        eb('employee_id', '=', employeeId),
        eb.and([eb('employee_id', 'is', null), eb('department_id', 'is', null)]),
      ];
      if (departmentId !== null) {
        orClauses.push(
          eb.and([eb('employee_id', 'is', null), eb('department_id', '=', departmentId)]),
        );
      }
      return eb.or(orClauses);
    })
    .execute();

  const candidates = rawCandidates.filter((p) => isPlanEffectiveOn(p, refDate));
  if (candidates.length === 0) return null;
  const empPlan = candidates.find((p) => p.employee_id === employeeId);
  if (empPlan) return empPlan;
  if (departmentId !== null) {
    const deptPlan = candidates.find(
      (p) => p.employee_id === null && p.department_id === departmentId,
    );
    if (deptPlan) return deptPlan;
  }
  return (
    candidates.find((p) => p.employee_id === null && p.department_id === null && p.is_default) ??
    candidates.find((p) => p.employee_id === null && p.department_id === null) ??
    null
  );
}

// ============================================================================
// 1. Commission Plan Queries & Commands
// ============================================================================

export const commissionPlanList = defineQuery({
  name: 'hr.commission.plan.list',
  input: zHrCommissionPlanList,
  access: STAFF_ROLES,
  handler: async (ctx, input): Promise<HrCommissionPlanListResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
    const isOwnerOrAdmin = role === 'owner' || role === 'admin';

    let legalEntityId: string;
    let selfEmp: Awaited<ReturnType<typeof resolveSelfEmployee>> | undefined;
    if (isOwnerOrAdmin) {
      legalEntityId = await resolveEntity(ctx, input.legalEntityId);
      await assertLegalEntityAllowed(ctx, legalEntityId);
    } else {
      selfEmp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
      const managedDepts = await loadManagedDepartmentSet(ctx.trx, ctx.orgId, callerUserId);
      if (input.legalEntityId) {
        await assertLegalEntityAllowed(ctx, input.legalEntityId);
        legalEntityId = input.legalEntityId;
      } else if (selfEmp) {
        legalEntityId = selfEmp.legal_entity_id;
      } else if (managedDepts.length > 0) {
        const managedIds = new Set(managedDepts.map((d) => d.id));
        const targetDeptId =
          input.departmentId && managedIds.has(input.departmentId)
            ? input.departmentId
            : managedDepts[0]!.id;
        const deptRow = await ctx.trx
          .selectFrom('ludy_hr.department')
          .select('legal_entity_id')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', targetDeptId)
          .executeTakeFirst();
        if (!deptRow) throw statementQueueForbidden();
        legalEntityId = deptRow.legal_entity_id;
      } else {
        throw selfNotLinked();
      }
    }

    let query = ctx.trx
      .selectFrom('ludy_hr.commission_plan')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId);

    if (!isOwnerOrAdmin || !input.includeInactive) {
      query = query.where('active', '=', true);
    }
    if (input.departmentId) {
      query = query.where('department_id', '=', input.departmentId);
    }
    if (input.employeeId) {
      query = query.where('employee_id', '=', input.employeeId);
    }

    const rows = await query
      .orderBy('active', 'desc')
      .orderBy('is_default', 'desc')
      .orderBy('name', 'asc')
      .orderBy('id', 'asc')
      .limit(500)
      .execute();

    const deptIds = [
      ...new Set(rows.map((r) => r.department_id).filter((id): id is string => id !== null)),
    ];
    const empIds = [
      ...new Set(rows.map((r) => r.employee_id).filter((id): id is string => id !== null)),
    ];

    const deptNames = await loadDepartmentNameMap(ctx.trx, ctx.orgId, deptIds);
    const empNames =
      !isOwnerOrAdmin && selfEmp && empIds.every((id) => id === selfEmp!.id)
        ? new Map<string, string>([[selfEmp.id, selfEmp.display_name]])
        : await loadEmployeeDisplayNamesForCaller(
            ctx.trx,
            ctx.orgId,
            [legalEntityId],
            empIds,
            isOwnerOrAdmin,
          );

    const activeCount = rows.filter((r) => r.active).length;

    return {
      legalEntityId,
      usingDefaults: activeCount === 0,
      presets: toPresetViews(),
      items: rows.map((r) => toPlanView(r, deptNames, empNames)),
    };
  },
});

export const commissionPlanUpsert = defineCommand({
  name: 'hr.commission.plan.upsert',
  input: zHrCommissionPlanUpsert,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'commission_plan', [
      'id',
      'legal_entity_id',
      'name',
      'preset_kind',
      'recognition_basis',
      'revenue_basis',
      'flat_rate_pct',
      'tiers_json',
      'default_clawback_enabled',
      'department_id',
      'employee_id',
      'is_default',
      'active',
      'effective_from',
      'effective_to',
      'note',
      'created_by',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrCommissionPlanActionResult> => {
    const callerUserId = userOf(ctx.actor);

    if (input.effectiveFrom && input.effectiveTo && input.effectiveTo < input.effectiveFrom) {
      throw planDatesInvalid();
    }

    let normalizedRule: ReturnType<typeof validateCommissionPlanRule>;
    try {
      normalizedRule = validateCommissionPlanRule({
        presetKind: input.presetKind,
        flatRatePct: input.flatRatePct ?? null,
        tiers: input.tiers as readonly CommissionTier[],
      });
    } catch (err) {
      throw planInvalidRule(err instanceof Error ? err.message : 'invalid rule');
    }

    let peekPlan: { id: string; legal_entity_id: string; employee_id: string | null } | undefined;
    if (input.planId) {
      // Peek without locking first so employee lock(s) are always acquired BEFORE locking
      // commission_plan FOR UPDATE (same lock order as employeeErase and statement commands).
      peekPlan = await ctx.trx
        .selectFrom('ludy_hr.commission_plan')
        .select(['id', 'legal_entity_id', 'employee_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.planId)
        .executeTakeFirst();
      if (!peekPlan) throw planNotFound();
      if (input.legalEntityId && input.legalEntityId !== peekPlan.legal_entity_id) {
        throw planNotFound();
      }
      await assertLegalEntityAllowed(ctx, peekPlan.legal_entity_id);
    }

    const legalEntityId = peekPlan
      ? peekPlan.legal_entity_id
      : await resolveEntity(ctx, input.legalEntityId);
    if (!peekPlan) {
      await assertLegalEntityAllowed(ctx, legalEntityId);
    }
    const departmentId = input.departmentId ?? null;
    const employeeId = input.employeeId ?? null;

    if (departmentId !== null && employeeId !== null) {
      throw planInvalidRule('cannot set both departmentId and employeeId on the same plan');
    }
    if (input.isDefault && (departmentId !== null || employeeId !== null)) {
      throw planInvalidRule('default plan must apply at org legal-entity scope');
    }

    if (departmentId !== null) {
      const dept = await ctx.trx
        .selectFrom('ludy_hr.department')
        .select(['id', 'legal_entity_id', 'archived_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', departmentId)
        .executeTakeFirst();
      if (!dept || dept.legal_entity_id !== legalEntityId || dept.archived_at !== null) {
        throw planDepartmentInvalid();
      }
    }

    // Lock involved employee(s) in deterministic sorted order BEFORE acquiring FOR UPDATE on
    // commission_plan so concurrent employeeErase / commissionStatementCreateManual never deadlock.
    const lockEmployeeIds = [
      ...new Set(
        [peekPlan?.employee_id ?? null, employeeId]
          .filter((id): id is string => id !== null)
          .map((id) => id.toLowerCase()),
      ),
    ].sort();
    for (const targetEmployeeId of lockEmployeeIds) {
      await lockEmployeeErasure(ctx.trx, ctx.orgId, targetEmployeeId);
    }

    if (employeeId !== null) {
      const emp = await loadActiveEmployeeStatus(ctx.trx, ctx.orgId, employeeId);
      if (
        !emp ||
        emp.legal_entity_id !== legalEntityId ||
        emp.erased_at !== null ||
        emp.status !== 'active'
      ) {
        throw employeeInactive();
      }
    }

    let existingById: { id: string; legal_entity_id: string } | undefined;
    if (input.planId) {
      existingById = await ctx.trx
        .selectFrom('ludy_hr.commission_plan')
        .select(['id', 'legal_entity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.planId)
        .forUpdate()
        .executeTakeFirst();
      if (!existingById) throw planNotFound();
      if (
        existingById.legal_entity_id !== legalEntityId ||
        (input.legalEntityId && input.legalEntityId !== existingById.legal_entity_id)
      ) {
        throw planNotFound();
      }
    }

    const tiersJson = JSON.stringify(normalizedRule.tiers);
    const note = input.note ?? null;
    const effectiveFrom = input.effectiveFrom ?? null;
    const effectiveTo = input.effectiveTo ?? null;

    try {
      if (existingById) {
        const updated = await ctx.trx
          .updateTable('ludy_hr.commission_plan')
          .set({
            name: input.name,
            preset_kind: normalizedRule.presetKind,
            recognition_basis: input.recognitionBasis,
            revenue_basis: input.revenueBasis,
            flat_rate_pct: normalizedRule.flatRatePct,
            tiers_json: tiersJson,
            default_clawback_enabled: input.defaultClawbackEnabled,
            department_id: departmentId,
            employee_id: employeeId,
            is_default: input.isDefault,
            active: true,
            effective_from: effectiveFrom,
            effective_to: effectiveTo,
            note,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existingById.id)
          .returning(['id', 'legal_entity_id', 'preset_kind', 'department_id', 'employee_id', 'is_default', 'active'])
          .executeTakeFirstOrThrow();

        ctx.audit({
          planId: updated.id,
          legalEntityId: updated.legal_entity_id,
          presetKind: updated.preset_kind,
          hasDepartmentScope: updated.department_id !== null,
          hasEmployeeScope: updated.employee_id !== null,
          isDefault: updated.is_default,
          action: 'updated',
        });

        return {
          planId: updated.id,
          legalEntityId: updated.legal_entity_id,
          presetKind: updated.preset_kind,
          departmentId: updated.department_id,
          employeeId: updated.employee_id,
          isDefault: updated.is_default,
          active: updated.active,
        };
      }

      // Archive any active plan on the same scope before inserting a new row so historical
      // statement lines keep referencing the exact plan rule that computed them.
      let scopeQuery = ctx.trx
        .selectFrom('ludy_hr.commission_plan')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('active', '=', true);
      scopeQuery =
        departmentId === null
          ? scopeQuery.where('department_id', 'is', null)
          : scopeQuery.where('department_id', '=', departmentId);
      scopeQuery =
        employeeId === null
          ? scopeQuery.where('employee_id', 'is', null)
          : scopeQuery.where('employee_id', '=', employeeId);
      const existingScope = await scopeQuery.forUpdate().executeTakeFirst();
      if (existingScope) {
        await ctx.trx
          .updateTable('ludy_hr.commission_plan')
          .set({ active: false, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existingScope.id)
          .execute();
      }

      const inserted = await ctx.trx
        .insertInto('ludy_hr.commission_plan')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: legalEntityId,
          name: input.name,
          preset_kind: normalizedRule.presetKind,
          recognition_basis: input.recognitionBasis,
          revenue_basis: input.revenueBasis,
          flat_rate_pct: normalizedRule.flatRatePct,
          tiers_json: tiersJson,
          default_clawback_enabled: input.defaultClawbackEnabled,
          department_id: departmentId,
          employee_id: employeeId,
          is_default: input.isDefault,
          active: true,
          effective_from: effectiveFrom,
          effective_to: effectiveTo,
          note,
          created_by: callerUserId,
          updated_at: ctx.now,
        })
        .returning(['id', 'legal_entity_id', 'preset_kind', 'department_id', 'employee_id', 'is_default', 'active'])
        .executeTakeFirstOrThrow();

      ctx.audit({
        planId: inserted.id,
        legalEntityId: inserted.legal_entity_id,
        presetKind: inserted.preset_kind,
        hasDepartmentScope: inserted.department_id !== null,
        hasEmployeeScope: inserted.employee_id !== null,
        isDefault: inserted.is_default,
        action: 'created',
      });

      return {
        planId: inserted.id,
        legalEntityId: inserted.legal_entity_id,
        presetKind: inserted.preset_kind,
        departmentId: inserted.department_id,
        employeeId: inserted.employee_id,
        isDefault: inserted.is_default,
        active: inserted.active,
      };
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw planScopeConflict();
      }
      throw err;
    }
  },
});

export const commissionPlanArchive = defineCommand({
  name: 'hr.commission.plan.archive',
  input: zHrCommissionPlanRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { planId: string }) => ({
    type: 'hr.commission_plan',
    id: input.planId,
  }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'commission_plan', ['active', 'is_default', 'updated_at'])],
  handler: async (ctx, input): Promise<HrCommissionPlanActionResult> => {
    const existing = await ctx.trx
      .selectFrom('ludy_hr.commission_plan')
      .select(['id', 'legal_entity_id', 'preset_kind', 'department_id', 'employee_id', 'is_default', 'active'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.planId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw planNotFound();
    await assertLegalEntityAllowed(ctx, existing.legal_entity_id);

    if (!existing.active) {
      return {
        planId: existing.id,
        legalEntityId: existing.legal_entity_id,
        presetKind: existing.preset_kind,
        departmentId: existing.department_id,
        employeeId: existing.employee_id,
        isDefault: existing.is_default,
        active: false,
      };
    }

    const updated = await ctx.trx
      .updateTable('ludy_hr.commission_plan')
      .set({ active: false, is_default: false, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.planId)
      .returning(['id', 'legal_entity_id', 'preset_kind', 'department_id', 'employee_id', 'is_default', 'active'])
      .executeTakeFirstOrThrow();

    ctx.audit({
      planId: updated.id,
      legalEntityId: updated.legal_entity_id,
      presetKind: updated.preset_kind,
      active: false,
    });

    return {
      planId: updated.id,
      legalEntityId: updated.legal_entity_id,
      presetKind: updated.preset_kind,
      departmentId: updated.department_id,
      employeeId: updated.employee_id,
      isDefault: updated.is_default,
      active: updated.active,
    };
  },
});

// ============================================================================
// 2. Commission Statement Queries & Commands
// ============================================================================

export const commissionStatementList = defineQuery({
  name: 'hr.commission.statement.list',
  input: zHrCommissionStatementList,
  access: STAFF_ROLES,
  handler: async (ctx, input): Promise<HrCommissionStatementListResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
    const isOwnerOrAdmin = role === 'owner' || role === 'admin';

    const managedDepts = isOwnerOrAdmin
      ? []
      : await loadManagedDepartmentSet(ctx.trx, ctx.orgId, callerUserId);
    const managedDeptIds = new Set(managedDepts.map((d) => d.id));

    if (!isOwnerOrAdmin && managedDeptIds.size === 0) {
      throw statementQueueForbidden();
    }
    if (!isOwnerOrAdmin && input.departmentId && !managedDeptIds.has(input.departmentId)) {
      throw departmentForbidden();
    }

    let legalEntityId: string;
    if (isOwnerOrAdmin) {
      legalEntityId = await resolveEntity(ctx, input.legalEntityId);
      await assertLegalEntityAllowed(ctx, legalEntityId);
    } else if (input.legalEntityId) {
      await assertLegalEntityAllowed(ctx, input.legalEntityId);
      legalEntityId = input.legalEntityId;
    } else {
      const targetDeptId = input.departmentId ?? managedDepts[0]!.id;
      const deptRow = await ctx.trx
        .selectFrom('ludy_hr.department')
        .select('legal_entity_id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', targetDeptId)
        .executeTakeFirst();
      if (!deptRow) throw statementQueueForbidden();
      legalEntityId = deptRow.legal_entity_id;
    }

    let baseQuery = ctx.trx
      .selectFrom('ludy_hr.commission_statement_line')
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where(legalEntityScopeSql());

    if (!isOwnerOrAdmin) {
      baseQuery = baseQuery.where('department_id', 'in', [...managedDeptIds]);
    }
    if (input.periodMonth) {
      baseQuery = baseQuery.where('period_month', '=', input.periodMonth);
    }
    if (input.employeeId) {
      baseQuery = baseQuery.where('employee_id', '=', input.employeeId);
    }
    if (input.departmentId) {
      baseQuery = baseQuery.where('department_id', '=', input.departmentId);
    }
    if (input.status) {
      baseQuery = baseQuery.where('status', '=', input.status);
    }
    if (input.lineKind) {
      baseQuery = baseQuery.where('line_kind', '=', input.lineKind);
    }

    const [rows, summaryBuckets] = await Promise.all([
      baseQuery
        .selectAll()
        .orderBy('period_month', 'desc')
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(input.limit)
        .execute(),
      baseQuery
        .select([
          'employee_id',
          'period_month',
          sql<number>`COUNT(*) FILTER (WHERE status = 'draft')::int`.as('draft_count'),
          sql<number>`COUNT(*) FILTER (WHERE status = 'approved')::int`.as('approved_count'),
          sql<number>`COUNT(*) FILTER (WHERE status = 'rejected')::int`.as('rejected_count'),
          sql<number>`COUNT(*) FILTER (WHERE status = 'cancelled')::int`.as('cancelled_count'),
          sql<number>`COUNT(*) FILTER (WHERE status = 'approved' AND payroll_run_id IS NOT NULL)::int`.as(
            'synced_count',
          ),
          sql<number>`COUNT(*) FILTER (WHERE status = 'approved' AND payroll_run_id IS NULL)::int`.as(
            'unsynced_approved_count',
          ),
          sql<string>`COALESCE(SUM(CASE WHEN line_kind = 'commission' AND status IN ('draft', 'approved') THEN eligible_revenue_vnd ELSE 0 END), 0)::text`.as(
            'eligible_revenue_vnd',
          ),
          sql<string>`COALESCE(SUM(CASE WHEN status = 'approved' AND commission_amount_vnd > 0 THEN commission_amount_vnd ELSE 0 END), 0)::text`.as(
            'approved_pos_vnd',
          ),
          sql<string>`COALESCE(SUM(CASE WHEN status = 'approved' AND commission_amount_vnd < 0 THEN commission_amount_vnd ELSE 0 END), 0)::text`.as(
            'approved_neg_vnd',
          ),
        ])
        .groupBy(['employee_id', 'period_month'])
        .execute(),
    ]);

    const empIds = [...new Set(rows.map((r) => r.employee_id))];
    const deptIds = [
      ...new Set(rows.map((r) => r.department_id).filter((id): id is string => id !== null)),
    ];
    const planIds = [
      ...new Set(rows.map((r) => r.plan_id).filter((id): id is string => id !== null)),
    ];

    const [empNames, deptNames, planNames] = await Promise.all([
      loadEmployeeDisplayNamesForCaller(
        ctx.trx,
        ctx.orgId,
        [legalEntityId],
        empIds,
        isOwnerOrAdmin,
      ),
      loadDepartmentNameMap(ctx.trx, ctx.orgId, deptIds),
      loadPlanNameMap(ctx.trx, ctx.orgId, planIds),
    ]);

    return {
      legalEntityId,
      periodMonth: input.periodMonth ?? null,
      summary: computeStatementSummaryFromBuckets(summaryBuckets),
      items: rows.map((r) => toLineView(r, empNames, deptNames, planNames)),
    };
  },
});

export const commissionStatementCreateManual = defineCommand({
  name: 'hr.commission.statement.create_manual',
  input: zHrCommissionStatementCreateManual,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'commission_statement_line', [
      'id',
      'legal_entity_id',
      'period_month',
      'employee_id',
      'plan_id',
      'department_id',
      'line_kind',
      'source_kind',
      'source_order_number',
      'order_date',
      'settlement_state',
      'split_pct',
      'eligible_revenue_vnd',
      'quota_target_vnd',
      'quota_attainment_pct',
      'effective_rate_pct',
      'commission_amount_vnd',
      'clawback_of_line_id',
      'status',
      'note',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrCommissionStatementActionResult> => {
    const callerUserId = userOf(ctx.actor);

    await lockEmployeeErasure(ctx.trx, ctx.orgId, input.employeeId);
    const emp = await loadActiveEmployeeStatus(ctx.trx, ctx.orgId, input.employeeId);
    if (!emp || emp.erased_at !== null || emp.status !== 'active') {
      throw employeeInactive();
    }
    await assertLegalEntityAllowed(ctx, emp.legal_entity_id);
    if (input.legalEntityId && input.legalEntityId !== emp.legal_entity_id) {
      throw employeeInactive();
    }
    const legalEntityId = emp.legal_entity_id;
    await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, legalEntityId, input.periodMonth);
    const effectiveDate = input.orderDate ?? `${input.periodMonth}-01`;

    await lockCommissionEmployeePeriod(ctx.trx, ctx.orgId, emp.id, input.periodMonth);

    let explicitPlanRow: RawCommissionPlanRow | null = null;
    if (input.planId !== undefined && input.planId !== null) {
      const fetched = await ctx.trx
        .selectFrom('ludy_hr.commission_plan')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.planId)
        .executeTakeFirst();
      if (
        !fetched ||
        fetched.legal_entity_id !== legalEntityId ||
        !fetched.active ||
        !isPlanEffectiveOn(fetched, effectiveDate) ||
        !planAppliesToEmployee(fetched, emp.id, emp.department_id)
      ) {
        throw planNotFound();
      }
      explicitPlanRow = fetched;
    }

    let planId: string | null = explicitPlanRow?.id ?? null;
    let eligibleRevenueVnd = '0';
    let quotaTargetVnd: string | null = input.quotaTargetVnd ?? null;
    let quotaAttainmentPct: string | null = null;
    let effectiveRatePct = '0.000';
    let commissionAmountVnd = '0';
    let splitPct = money(input.splitPct).toDecimalPlaces(3).toFixed(3);
    let clawbackOfLineId: string | null = null;

    if (input.lineKind === 'commission') {
      if (input.clawbackOfLineId) {
        throw clawbackSourceInvalid();
      }
      if (input.grossRevenueVnd === undefined) {
        throw amountInvalid('Cần nhập doanh thu đủ điều kiện để tính hoa hồng');
      }

      let planRow: RawCommissionPlanRow | null = explicitPlanRow;
      if (planRow === null) {
        planRow = await resolveApplicableActivePlan(
          ctx.trx,
          ctx.orgId,
          legalEntityId,
          emp.id,
          emp.department_id,
          effectiveDate,
        );
        planId = planRow?.id ?? null;
      }

      const defaultPreset = VN_SME_COMMISSION_PRESETS[0]!;
      const rule = planRow
        ? {
            presetKind: planRow.preset_kind,
            flatRatePct: planRow.flat_rate_pct,
            tiers: parseTiersJson(planRow.tiers_json) as readonly CommissionTier[],
          }
        : {
            presetKind: defaultPreset.presetKind,
            flatRatePct: defaultPreset.flatRatePct,
            tiers: defaultPreset.tiers,
          };

      let priorCumulativeRevenueVnd = input.priorCumulativeRevenueVnd;
      if (priorCumulativeRevenueVnd === undefined) {
        const priorRows = await ctx.trx
          .selectFrom('ludy_hr.commission_statement_line')
          .select('eligible_revenue_vnd')
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', legalEntityId)
          .where('employee_id', '=', emp.id)
          .where('period_month', '=', input.periodMonth)
          .where('line_kind', '=', 'commission')
          .where('status', 'in', ['draft', 'approved'])
          .execute();
        let sumPrior = ZERO;
        for (const r of priorRows) {
          sumPrior = sumPrior.plus(money(r.eligible_revenue_vnd));
        }
        priorCumulativeRevenueVnd = sumPrior.toDecimalPlaces(2).toFixed();
      }

      let calc: ReturnType<typeof calculateSalesCommission>;
      try {
        calc = calculateSalesCommission({
          plan: rule,
          grossRevenueVnd: input.grossRevenueVnd,
          splitPct: input.splitPct,
          priorCumulativeRevenueVnd,
          quotaTargetVnd: input.quotaTargetVnd ?? null,
        });
      } catch (err) {
        throw amountInvalid(err instanceof Error ? err.message : 'Tham số tính hoa hồng không hợp lệ');
      }

      splitPct = calc.splitPct;
      eligibleRevenueVnd = calc.eligibleRevenueVnd;
      quotaTargetVnd = calc.quotaTargetVnd;
      quotaAttainmentPct = clampQuotaAttainmentPct(calc.quotaAttainmentPct);
      effectiveRatePct = calc.effectiveRatePct;
      commissionAmountVnd = calc.commissionAmountVnd;
    } else if (input.lineKind === 'clawback') {
      if (input.clawbackOfLineId) {
        const orig = await ctx.trx
          .selectFrom('ludy_hr.commission_statement_line')
          .select([
            'id',
            'legal_entity_id',
            'employee_id',
            'plan_id',
            'line_kind',
            'status',
            'effective_rate_pct',
            'commission_amount_vnd',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.clawbackOfLineId)
          .forUpdate()
          .executeTakeFirst();
        if (
          !orig ||
          orig.legal_entity_id !== legalEntityId ||
          orig.employee_id !== emp.id ||
          orig.line_kind !== 'commission' ||
          orig.status !== 'approved' ||
          !money(orig.commission_amount_vnd).greaterThan(ZERO)
        ) {
          throw clawbackSourceInvalid();
        }
        clawbackOfLineId = orig.id;
        planId = orig.plan_id;
        effectiveRatePct = orig.effective_rate_pct;
        let cb: ReturnType<typeof calculateCommissionClawback>;
        try {
          cb = calculateCommissionClawback({
            originalCommissionVnd: orig.commission_amount_vnd,
            refundRatioPct: input.refundRatioPct,
          });
        } catch (err) {
          throw amountInvalid(err instanceof Error ? err.message : 'Tham số hoàn trừ hoa hồng không hợp lệ');
        }
        if (!money(cb.clawbackAmountVnd).lessThan(ZERO)) {
          throw amountInvalid('Số tiền hoàn trừ hoa hồng phải nhỏ hơn 0');
        }
        commissionAmountVnd = cb.clawbackAmountVnd;
        eligibleRevenueVnd = input.grossRevenueVnd
          ? normalizeStage6bMoney(input.grossRevenueVnd)
          : '0';
      } else {
        if (input.commissionAmountVnd === undefined || !money(input.commissionAmountVnd).lessThan(ZERO)) {
          throw amountInvalid('Dòng hoàn trừ hoa hồng phải có số tiền âm (< 0 VND)');
        }
        commissionAmountVnd = normalizeStage6bMoney(input.commissionAmountVnd);
        eligibleRevenueVnd = input.grossRevenueVnd
          ? normalizeStage6bMoney(input.grossRevenueVnd)
          : '0';
        effectiveRatePct = '0.000';
      }
    } else {
      // adjustment
      if (input.clawbackOfLineId) {
        throw clawbackSourceInvalid();
      }
      if (input.commissionAmountVnd === undefined || money(input.commissionAmountVnd).lessThan(ZERO)) {
        throw amountInvalid('Dòng điều chỉnh hoa hồng phải có số tiền không âm (>= 0 VND)');
      }
      commissionAmountVnd = normalizeStage6bMoney(input.commissionAmountVnd);
      eligibleRevenueVnd = input.grossRevenueVnd
        ? normalizeStage6bMoney(input.grossRevenueVnd)
        : '0';
      effectiveRatePct = '0.000';
    }

    // Record lock-ordered creation timestamp after acquiring lockCommissionEmployeePeriod so
    // concurrent transactions that started earlier cannot receive a created_at earlier than
    // prior lines they already incorporated into progressive brackets.
    const orderedCreatedAt = (
      await sql<{ ts: string }>`
        SELECT GREATEST(
          pg_catalog.clock_timestamp(),
          COALESCE(
            (
              SELECT MAX(c.created_at) + interval '1 microsecond'
                FROM ludy_hr.commission_statement_line c
               WHERE c.org_id = ${ctx.orgId}::uuid
                 AND c.legal_entity_id = ${legalEntityId}::uuid
                 AND c.employee_id = ${emp.id}::uuid
                 AND c.period_month = ${input.periodMonth}
            ),
            pg_catalog.clock_timestamp()
          )
        )::text AS ts
      `.execute(ctx.trx)
    ).rows[0]!.ts;

    try {
      const inserted = await ctx.trx
        .insertInto('ludy_hr.commission_statement_line')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: legalEntityId,
          period_month: input.periodMonth,
          employee_id: emp.id,
          plan_id: planId,
          department_id: emp.department_id,
          line_kind: input.lineKind,
          source_kind: 'manual_batch',
          source_order_number: input.sourceOrderNumber ?? null,
          order_date: input.orderDate ?? null,
          settlement_state: 'manual',
          split_pct: splitPct,
          eligible_revenue_vnd: eligibleRevenueVnd,
          quota_target_vnd: quotaTargetVnd,
          quota_attainment_pct: quotaAttainmentPct,
          effective_rate_pct: effectiveRatePct,
          commission_amount_vnd: commissionAmountVnd,
          clawback_of_line_id: clawbackOfLineId,
          status: 'draft',
          note: input.note ?? null,
          created_by: callerUserId,
          created_at: orderedCreatedAt,
          updated_at: ctx.now,
        })
        .returning([
          'id',
          'period_month',
          'employee_id',
          'line_kind',
          'status',
          'commission_amount_vnd',
          'effective_rate_pct',
        ])
        .executeTakeFirstOrThrow();

      ctx.audit({
        lineId: inserted.id,
        legalEntityId,
        periodMonth: inserted.period_month,
        employeeId: inserted.employee_id,
        lineKind: inserted.line_kind,
        sourceKind: 'manual_batch',
        hasPlan: planId !== null,
        hasClawbackSource: clawbackOfLineId !== null,
      });

      await emitCommissionApprovalWaiting(ctx, {
        lineId: inserted.id,
        legalEntityId,
        departmentId: emp.department_id,
      });

      return {
        lineId: inserted.id,
        periodMonth: inserted.period_month,
        employeeId: inserted.employee_id,
        lineKind: inserted.line_kind,
        status: inserted.status,
        commissionAmountVnd: inserted.commission_amount_vnd,
        effectiveRatePct: inserted.effective_rate_pct,
      };
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw duplicateLine();
      }
      throw err;
    }
  },
});

export const commissionStatementApprove = defineCommand({
  name: 'hr.commission.statement.approve',
  input: zHrCommissionStatementApprove,
  risk: 'R2',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: { lineId: string }) => ({
    type: 'hr.commission_statement_line',
    id: input.lineId,
  }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'commission_statement_line', [
      'status',
      'decision_note',
      'reviewed_by',
      'reviewed_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrCommissionStatementActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
    const isOwnerOrAdmin = role === 'owner' || role === 'admin';

    // Peek without locking first so period and employee locks are always acquired BEFORE
    // locking the statement line (same lock order as payroll-run / stage8c / employeeErase).
    const peek = await ctx.trx
      .selectFrom('ludy_hr.commission_statement_line')
      .select(['id', 'legal_entity_id', 'period_month', 'employee_id', 'department_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.lineId)
      .executeTakeFirst();
    if (!peek) throw lineNotFound();

    if (isOwnerOrAdmin) {
      await assertLegalEntityAllowed(ctx, peek.legal_entity_id);
    } else {
      const managedDepts = await loadManagedDepartmentSet(ctx.trx, ctx.orgId, callerUserId);
      const managedSet = new Set(managedDepts.map((d) => d.id));
      if (!peek.department_id || !managedSet.has(peek.department_id)) {
        throw departmentForbidden();
      }
    }

    await lockOvertimeRun(ctx.trx, ctx.orgId, peek.legal_entity_id, peek.period_month);
    await lockAndVerifyActiveEmployeeForReviewer(
      ctx.trx,
      ctx.orgId,
      peek.employee_id,
      peek.department_id,
      isOwnerOrAdmin,
    );

    const existing = await ctx.trx
      .selectFrom('ludy_hr.commission_statement_line')
      .select([
        'id',
        'legal_entity_id',
        'period_month',
        'employee_id',
        'department_id',
        'line_kind',
        'status',
        'created_by',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.lineId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw lineNotFound();

    if (existing.status !== 'draft') {
      throw invalidLineState('Chỉ duyệt được dòng sao kê hoa hồng đang ở trạng thái nháp');
    }
    await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, existing.legal_entity_id, existing.period_month);

    const allowSoleOwnerApprove =
      isOwnerOrAdmin &&
      !(await hasOtherEligibleL1Reviewer(
        ctx.trx,
        ctx.orgId,
        existing.department_id,
        existing.employee_id,
        existing.created_by,
        callerUserId,
      ));

    const selfApproved = await assertStage6bNotSelfApprover(
      ctx.trx,
      ctx.orgId,
      callerUserId,
      role,
      existing.employee_id,
      existing.created_by,
      allowSoleOwnerApprove,
    );

    const updated = await ctx.trx
      .updateTable('ludy_hr.commission_statement_line')
      .set({
        status: 'approved',
        decision_note: input.decisionNote ?? null,
        reviewed_by: callerUserId,
        reviewed_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning([
        'id',
        'period_month',
        'employee_id',
        'line_kind',
        'status',
        'commission_amount_vnd',
        'effective_rate_pct',
      ])
      .executeTakeFirstOrThrow();

    ctx.audit({
      lineId: updated.id,
      legalEntityId: existing.legal_entity_id,
      periodMonth: updated.period_month,
      employeeId: updated.employee_id,
      lineKind: updated.line_kind,
      status: updated.status,
      selfApproved,
    });

    return {
      lineId: updated.id,
      periodMonth: updated.period_month,
      employeeId: updated.employee_id,
      lineKind: updated.line_kind,
      status: updated.status,
      commissionAmountVnd: updated.commission_amount_vnd,
      effectiveRatePct: updated.effective_rate_pct,
      selfApproved,
    };
  },
});

export const commissionStatementReject = defineCommand({
  name: 'hr.commission.statement.reject',
  input: zHrCommissionStatementReject,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: { lineId: string }) => ({
    type: 'hr.commission_statement_line',
    id: input.lineId,
  }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'commission_statement_line', [
      'status',
      'decision_note',
      'reviewed_by',
      'reviewed_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrCommissionStatementActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
    const isOwnerOrAdmin = role === 'owner' || role === 'admin';

    // Peek without locking first so employee lock is always acquired BEFORE locking the
    // statement line (same lock order as employeeErase, preventing deadlocks).
    const peek = await ctx.trx
      .selectFrom('ludy_hr.commission_statement_line')
      .select(['id', 'legal_entity_id', 'employee_id', 'department_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.lineId)
      .executeTakeFirst();
    if (!peek) throw lineNotFound();

    if (isOwnerOrAdmin) {
      await assertLegalEntityAllowed(ctx, peek.legal_entity_id);
      await lockEmployeeErasure(ctx.trx, ctx.orgId, peek.employee_id);
    } else {
      const managedDepts = await loadManagedDepartmentSet(ctx.trx, ctx.orgId, callerUserId);
      const managedSet = new Set(managedDepts.map((d) => d.id));
      if (!peek.department_id || !managedSet.has(peek.department_id)) {
        throw departmentForbidden();
      }
      // Acquire employee advisory lock BEFORE verifyL1CurrentDepartmentForReject
      // (matching owner/admin branch and commissionStatementApprove / commissionStatementCreateManual).
      await lockEmployeeErasure(ctx.trx, ctx.orgId, peek.employee_id);
      await verifyL1CurrentDepartmentForReject(
        ctx.trx,
        ctx.orgId,
        peek.employee_id,
        peek.department_id,
      );
    }

    const existing = await ctx.trx
      .selectFrom('ludy_hr.commission_statement_line')
      .select([
        'id',
        'legal_entity_id',
        'period_month',
        'employee_id',
        'department_id',
        'line_kind',
        'status',
        'created_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.lineId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw lineNotFound();

    if (existing.status !== 'draft') {
      throw invalidLineState('Chỉ từ chối được dòng sao kê hoa hồng đang ở trạng thái nháp');
    }

    // Beneficiary cannot self-reject their own draft line (e.g. an L1 manager rejecting a
    // negative clawback created against themselves) unless no other eligible reviewer exists.
    const allowSoleOwnerReject =
      isOwnerOrAdmin &&
      !(await hasOtherEligibleL1Reviewer(
        ctx.trx,
        ctx.orgId,
        existing.department_id,
        existing.employee_id,
        null,
        callerUserId,
      ));
    await assertStage6bNotSelfApprover(
      ctx.trx,
      ctx.orgId,
      callerUserId,
      role,
      existing.employee_id,
      null,
      allowSoleOwnerReject,
    );

    if (existing.line_kind === 'commission') {
      await lockCommissionEmployeePeriod(ctx.trx, ctx.orgId, existing.employee_id, existing.period_month);
      await assertNoLaterCommissionLine(ctx.trx, ctx.orgId, existing.legal_entity_id, existing);
    }

    let updated: {
      id: string;
      period_month: string;
      employee_id: string;
      line_kind: HrCommissionLineKindValue;
      status: HrCommissionLineStatusValue;
      commission_amount_vnd: string;
      effective_rate_pct: string;
    };
    try {
      updated = await ctx.trx
        .updateTable('ludy_hr.commission_statement_line')
        .set({
          status: 'rejected',
          decision_note: input.decisionNote,
          reviewed_by: callerUserId,
          reviewed_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returning([
          'id',
          'period_month',
          'employee_id',
          'line_kind',
          'status',
          'commission_amount_vnd',
          'effective_rate_pct',
        ])
        .executeTakeFirstOrThrow();
    } catch (err) {
      if (isPgLaterLineError(err)) {
        throw laterLineExists();
      }
      throw err;
    }

    ctx.audit({
      lineId: updated.id,
      legalEntityId: existing.legal_entity_id,
      periodMonth: updated.period_month,
      employeeId: updated.employee_id,
      lineKind: updated.line_kind,
      status: updated.status,
    });

    return {
      lineId: updated.id,
      periodMonth: updated.period_month,
      employeeId: updated.employee_id,
      lineKind: updated.line_kind,
      status: updated.status,
      commissionAmountVnd: updated.commission_amount_vnd,
      effectiveRatePct: updated.effective_rate_pct,
    };
  },
});

export const commissionStatementCancel = defineCommand({
  name: 'hr.commission.statement.cancel',
  input: zHrCommissionStatementRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { lineId: string }) => ({
    type: 'hr.commission_statement_line',
    id: input.lineId,
  }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'commission_statement_line', ['status', 'cancelled_by', 'updated_at'])],
  handler: async (ctx, input): Promise<HrCommissionStatementActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
    // Peek without locking first so employee advisory lock is always acquired BEFORE locking the
    // statement line (matching employeeErase, employeeLinkMember, approve, and reject).
    const peek = await ctx.trx
      .selectFrom('ludy_hr.commission_statement_line')
      .select(['id', 'legal_entity_id', 'employee_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.lineId)
      .executeTakeFirst();
    if (!peek) throw lineNotFound();
    await assertLegalEntityAllowed(ctx, peek.legal_entity_id);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, peek.employee_id);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.commission_statement_line')
      .select([
        'id',
        'legal_entity_id',
        'period_month',
        'employee_id',
        'department_id',
        'line_kind',
        'status',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.lineId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw lineNotFound();

    if (existing.status !== 'draft') {
      throw invalidLineState('Chỉ hủy được dòng sao kê hoa hồng đang ở trạng thái nháp');
    }

    // Beneficiary cannot self-cancel their own draft line (e.g. an owner/admin cancelling a
    // negative clawback created against themselves) unless sole-owner OPC with no other L1 reviewer.
    const allowSoleOwnerCancel = !(await hasOtherEligibleL1Reviewer(
      ctx.trx,
      ctx.orgId,
      existing.department_id,
      existing.employee_id,
      null,
      callerUserId,
    ));
    await assertStage6bNotSelfApprover(
      ctx.trx,
      ctx.orgId,
      callerUserId,
      role,
      existing.employee_id,
      null,
      allowSoleOwnerCancel,
    );

    if (existing.line_kind === 'commission') {
      await lockCommissionEmployeePeriod(ctx.trx, ctx.orgId, existing.employee_id, existing.period_month);
      await assertNoLaterCommissionLine(ctx.trx, ctx.orgId, existing.legal_entity_id, existing);
    }

    let updated: {
      id: string;
      period_month: string;
      employee_id: string;
      line_kind: HrCommissionLineKindValue;
      status: HrCommissionLineStatusValue;
      commission_amount_vnd: string;
      effective_rate_pct: string;
    };
    try {
      updated = await ctx.trx
        .updateTable('ludy_hr.commission_statement_line')
        .set({ status: 'cancelled', cancelled_by: callerUserId, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returning([
          'id',
          'period_month',
          'employee_id',
          'line_kind',
          'status',
          'commission_amount_vnd',
          'effective_rate_pct',
        ])
        .executeTakeFirstOrThrow();
    } catch (err) {
      if (isPgLaterLineError(err)) {
        throw laterLineExists();
      }
      throw err;
    }

    ctx.audit({
      lineId: updated.id,
      legalEntityId: existing.legal_entity_id,
      periodMonth: updated.period_month,
      employeeId: updated.employee_id,
      lineKind: updated.line_kind,
      status: updated.status,
    });

    return {
      lineId: updated.id,
      periodMonth: updated.period_month,
      employeeId: updated.employee_id,
      lineKind: updated.line_kind,
      status: updated.status,
      commissionAmountVnd: updated.commission_amount_vnd,
      effectiveRatePct: updated.effective_rate_pct,
    };
  },
});

// ============================================================================
// 3. Rep Self-Service Commission Statement Query
// ============================================================================

export const selfCommissionStatementList = defineQuery({
  name: 'hr.self.commission.statement.list',
  input: zHrSelfCommissionStatementList,
  access: STAFF_ROLES,
  handler: async (ctx, input): Promise<HrSelfCommissionStatementListResult> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    let baseQuery = ctx.trx
      .selectFrom('ludy_hr.commission_statement_line')
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id);

    if (input.periodMonth) {
      baseQuery = baseQuery.where('period_month', '=', input.periodMonth);
    }
    if (input.status) {
      baseQuery = baseQuery.where('status', '=', input.status);
    }

    let pageQuery = baseQuery;
    if (input.cursor !== undefined) {
      // Keyset cursor comparison in PostgreSQL using the stored microsecond timestamptz so lines
      // created within the same millisecond paginate deterministically without gaps or duplicates.
      // Scoped to the caller's own (org_id, employee_id, optional period_month) so foreign or
      // cross-period cursor UUIDs fail closed to an empty page without leaking existence.
      pageQuery = pageQuery.where(
        input.periodMonth
          ? sql<boolean>`EXISTS (
              SELECT 1
                FROM ludy_hr.commission_statement_line cur
               WHERE cur.org_id = ${ctx.orgId}::uuid
                 AND cur.employee_id = ${emp.id}::uuid
                 AND cur.period_month = ${input.periodMonth}
                 AND cur.id = ${input.cursor}::uuid
                 AND (ludy_hr.commission_statement_line.period_month, ludy_hr.commission_statement_line.created_at, ludy_hr.commission_statement_line.id) < (cur.period_month, cur.created_at, cur.id)
            )`
          : sql<boolean>`EXISTS (
              SELECT 1
                FROM ludy_hr.commission_statement_line cur
               WHERE cur.org_id = ${ctx.orgId}::uuid
                 AND cur.employee_id = ${emp.id}::uuid
                 AND cur.id = ${input.cursor}::uuid
                 AND (ludy_hr.commission_statement_line.period_month, ludy_hr.commission_statement_line.created_at, ludy_hr.commission_statement_line.id) < (cur.period_month, cur.created_at, cur.id)
            )`,
      );
    }

    const [fetchedRows, summaryBuckets] = await Promise.all([
      pageQuery
        .selectAll()
        .orderBy('period_month', 'desc')
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(input.limit + 1)
        .execute(),
      baseQuery
        .select([
          'employee_id',
          'period_month',
          sql<number>`COUNT(*) FILTER (WHERE status = 'draft')::int`.as('draft_count'),
          sql<number>`COUNT(*) FILTER (WHERE status = 'approved')::int`.as('approved_count'),
          sql<number>`COUNT(*) FILTER (WHERE status = 'rejected')::int`.as('rejected_count'),
          sql<number>`COUNT(*) FILTER (WHERE status = 'cancelled')::int`.as('cancelled_count'),
          sql<number>`COUNT(*) FILTER (WHERE status = 'approved' AND payroll_run_id IS NOT NULL)::int`.as(
            'synced_count',
          ),
          sql<number>`COUNT(*) FILTER (WHERE status = 'approved' AND payroll_run_id IS NULL)::int`.as(
            'unsynced_approved_count',
          ),
          sql<string>`COALESCE(SUM(CASE WHEN line_kind = 'commission' AND status IN ('draft', 'approved') THEN eligible_revenue_vnd ELSE 0 END), 0)::text`.as(
            'eligible_revenue_vnd',
          ),
          sql<string>`COALESCE(SUM(CASE WHEN status = 'approved' AND commission_amount_vnd > 0 THEN commission_amount_vnd ELSE 0 END), 0)::text`.as(
            'approved_pos_vnd',
          ),
          sql<string>`COALESCE(SUM(CASE WHEN status = 'approved' AND commission_amount_vnd < 0 THEN commission_amount_vnd ELSE 0 END), 0)::text`.as(
            'approved_neg_vnd',
          ),
        ])
        .groupBy(['employee_id', 'period_month'])
        .execute(),
    ]);

    const hasMore = fetchedRows.length > input.limit;
    const rows = hasMore ? fetchedRows.slice(0, input.limit) : fetchedRows;
    const nextCursor = hasMore && rows.length > 0 ? rows[rows.length - 1]!.id : null;

    const refDate = input.periodMonth ? `${input.periodMonth}-01` : iso(new Date());
    const activePlanRow = await resolveApplicableActivePlan(
      ctx.trx,
      ctx.orgId,
      emp.legal_entity_id,
      emp.id,
      emp.department_id,
      refDate,
    );

    const deptIds = [
      ...new Set(
        [
          ...rows.map((r) => r.department_id),
          activePlanRow?.department_id ?? null,
          emp.department_id,
        ].filter((id): id is string => id !== null),
      ),
    ];
    const planIds = [
      ...new Set(
        [...rows.map((r) => r.plan_id), activePlanRow?.id ?? null].filter(
          (id): id is string => id !== null,
        ),
      ),
    ];

    const [deptNames, planNames] = await Promise.all([
      loadDepartmentNameMap(ctx.trx, ctx.orgId, deptIds),
      loadPlanNameMap(ctx.trx, ctx.orgId, planIds),
    ]);
    const selfNameMap = new Map<string, string>([[emp.id, emp.display_name]]);

    return {
      employeeId: emp.id,
      periodMonth: input.periodMonth ?? null,
      activePlan: activePlanRow ? toPlanView(activePlanRow, deptNames, selfNameMap) : null,
      summary: computeStatementSummaryFromBuckets(summaryBuckets),
      items: rows.map((r) => toLineView(r, selfNameMap, deptNames, planNames)),
      hasMore,
      nextCursor,
    };
  },
});

// ============================================================================
// Stage 39C Slice 2 (#10856): CRM/Finance 131 Read-Only Attribution, Clawbacks,
// Single-Shot Draft Payroll Sync, Ly Brief Source/Audit, Vy Watches
// ============================================================================

const HUNDRED = money('100');
const POOL_SPIKE_PCT_THRESHOLD = money('25');
const POOL_RATE_DELTA_PP_THRESHOLD = money('3');
const COLLECTED_131_LOOKBACK_MONTHS = 6;
const MAX_CRM_ATTRIBUTION_PAGES = 10;
const UNPAID_SETTLEMENT_STATES: ReadonlySet<HrCommissionSettlementStateValue> = new Set([
  'unpaid',
  'overdue',
  'not_invoiced',
  'partly_paid',
]);
const COMMISSION_BRIEF_SCHEMA_KEYWORDS = new Set<string>([
  'org',
  'department',
  'summary',
  'scope',
  'draft',
  'approved',
  'rejected',
  'cancelled',
  'paid',
  'partly_paid',
  'unpaid',
  'overdue',
  'not_invoiced',
  'confirmed_order',
  'manual',
  'status',
  'kind',
  'count',
  'flagged',
  'source',
  'periodmonth',
  'linecount',
  'draftcount',
  'approvedcount',
  'syncedcount',
  'amountvnd',
  'employeealias',
  'orderalias',
  'settlementstate',
]);

function isOrderFullyCollected131(
  order: Pick<SalesOrderCommissionFact, 'total'>,
  settlement: SalesOrderSettlementItem | undefined,
): boolean {
  if (!settlement || settlement.state !== 'paid') return false;
  const orderTotal = money(order.total);
  const billedTotal = money(settlement.orderBilledTotal ?? settlement.issuedTotal);
  // Require at least the full order total (counted per-order on multi-order invoices)
  // to have been invoiced and settled on AR 131 so a paid partial deposit never triggers
  // 100% commission on the full order.
  return orderTotal.greaterThan(ZERO) && billedTotal.greaterThanOrEqualTo(orderTotal);
}

async function findFirstOpenCommissionMonth(
  trx: Trx,
  orgId: string,
  legalEntityId: string,
  startMonth: string,
): Promise<string> {
  const closedMonths = new Set(await loadLockedPayrollMonths(trx, orgId, legalEntityId));
  let candidate = startMonth;
  for (let i = 0; i < 120; i += 1) {
    if (!closedMonths.has(candidate)) {
      return candidate;
    }
    candidate = nextMonth(candidate);
  }
  throw new DomainError(
    'HR_RUN_NOT_DRAFT',
    409,
    'Không tìm thấy kỳ lương nháp mở tiếp theo để chuyển dư hoàn trừ Điều 102',
  );
}

function nextMonth(periodMonth: string): string {
  const [yStr, mStr] = periodMonth.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}

function monthEndDate(periodMonth: string): string {
  const [yStr, mStr] = periodMonth.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${periodMonth}-${String(lastDay).padStart(2, '0')}`;
}

function previousMonthEndDate(periodMonth: string): string {
  const [yStr, mStr] = periodMonth.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = new Date(Date.UTC(y, m - 1, 0));
  const py = d.getUTCFullYear();
  const pm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const pd = String(d.getUTCDate()).padStart(2, '0');
  return `${py}-${pm}-${pd}`;
}

function monthsBackStartDate(periodMonth: string, lookbackMonths: number): string {
  let cursor = periodMonth;
  for (let i = 1; i < lookbackMonths; i += 1) {
    cursor = previousMonth(cursor);
  }
  return `${cursor}-01`;
}

function nextIsoDate(isoDate: string): string {
  const [yStr, mStr, dStr] = isoDate.split('-');
  const d = new Date(Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr) + 1));
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function orgPlansCoverWindow(
  plans: readonly Pick<
    RawCommissionPlanRow,
    'active' | 'department_id' | 'employee_id' | 'effective_from' | 'effective_to'
  >[],
  windowStart: string,
  windowEnd: string,
): boolean {
  const intervals: Array<{ from: string; to: string }> = [];
  for (const p of plans) {
    if (!p.active || p.department_id !== null || p.employee_id !== null) continue;
    const rawFrom = p.effective_from === null ? windowStart : iso(p.effective_from);
    const rawTo = p.effective_to === null ? windowEnd : iso(p.effective_to);
    if (rawTo < windowStart || rawFrom > windowEnd) continue;
    intervals.push({
      from: rawFrom < windowStart ? windowStart : rawFrom,
      to: rawTo > windowEnd ? windowEnd : rawTo,
    });
  }
  if (intervals.length === 0) return false;
  intervals.sort((a, b) =>
    a.from !== b.from ? a.from.localeCompare(b.from) : a.to.localeCompare(b.to),
  );
  let nextNeeded = windowStart;
  for (const span of intervals) {
    if (span.from > nextNeeded) return false;
    if (span.to >= windowEnd) return true;
    const after = nextIsoDate(span.to);
    if (after > nextNeeded) nextNeeded = after;
  }
  return false;
}

function isSafeForbiddenTerm(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length < 2 || trimmed === HR_ERASED_NAME) return false;
  if (COMMISSION_BRIEF_SCHEMA_KEYWORDS.has(trimmed.toLowerCase())) return false;
  return true;
}

async function loadActiveDepartmentManagerUserId(
  trx: Trx,
  orgId: string,
  departmentId: string | null,
): Promise<string | null> {
  if (departmentId === null) return null;
  const dept = await trx
    .selectFrom('ludy_hr.department')
    .select(['manager_user_id', 'archived_at'])
    .where('org_id', '=', orgId)
    .where('id', '=', departmentId)
    .executeTakeFirst();
  if (!dept || dept.archived_at !== null || !dept.manager_user_id) return null;
  return dept.manager_user_id;
}

async function emitCommissionApprovalWaiting(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'emit'>,
  params: { lineId: string; legalEntityId: string; departmentId: string | null },
): Promise<void> {
  const departmentManagerUserId = await loadActiveDepartmentManagerUserId(
    ctx.trx,
    ctx.orgId,
    params.departmentId,
  );
  await ctx.emit('hr.approval.waiting', {
    requestKind: 'commission_statement',
    requestId: params.lineId,
    legalEntityId: params.legalEntityId,
    ...(departmentManagerUserId !== null ? { departmentManagerUserId } : {}),
  });
}

async function safeCrossAppQuery<T>(
  ctx: Pick<QueryContext, 'query'>,
  name: string,
  input: Record<string, unknown>,
): Promise<{ ok: true; value: T } | { ok: false; reason: 'off' | 'denied' }> {
  try {
    const res = await ctx.query<T>(name, input);
    if (res.status === 'ok') {
      return { ok: true, value: res.value };
    }
    return { ok: false, reason: 'off' };
  } catch (error) {
    if (error instanceof DomainError) {
      if (
        error.code === 'MODULE_OFF' ||
        error.code === 'QUERY_NOT_FOUND' ||
        error.code === 'UNKNOWN_QUERY'
      ) {
        return { ok: false, reason: 'off' };
      }
      if (error.code === SIGNAL_PARTIAL_VIEW_CODE || error.code === 'FORBIDDEN') {
        return { ok: false, reason: 'denied' };
      }
    }
    throw error;
  }
}

function chunkArray<T>(items: readonly T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

async function loadFinanceSettlementsForOrders(
  ctx: Pick<QueryContext, 'query'>,
  orderIds: readonly string[],
  asOfDate?: string,
): Promise<{
  available: boolean;
  reason: 'off' | 'denied' | null;
  byOrderId: Map<string, SalesOrderSettlementItem>;
}> {
  const uniqueIds = [...new Set(orderIds)];
  const byOrderId = new Map<string, SalesOrderSettlementItem>();
  if (uniqueIds.length === 0) {
    return { available: true, reason: null, byOrderId };
  }
  for (const chunk of chunkArray(uniqueIds, SALES_ORDER_SETTLEMENT_ORDERS_MAX)) {
    const res = await safeCrossAppQuery<SalesOrderSettlement>(
      ctx,
      'finance.sales_order.settlement',
      {
        orderIds: chunk,
        includeOrderBilledTotal: true,
        ...(asOfDate !== undefined ? { asOfDate } : {}),
      },
    );
    if (!res.ok) {
      return { available: false, reason: res.reason, byOrderId: new Map() };
    }
    for (const item of res.value.items) {
      byOrderId.set(item.orderId.toLowerCase(), item);
    }
  }
  return { available: true, reason: null, byOrderId };
}

async function fetchCommissionFactsWindow(
  ctx: Pick<QueryContext, 'query'>,
  queryBase: Record<string, unknown>,
  paginateAll: boolean,
  skipOrderIds?: ReadonlySet<string>,
): Promise<
  { ok: true; items: SalesOrderCommissionFact[]; truncated: boolean } | { ok: false }
> {
  const maxCollectedPages = paginateAll ? MAX_CRM_ATTRIBUTION_PAGES : 1;
  const maxScanPages = paginateAll ? MAX_CRM_ATTRIBUTION_PAGES * 2 : 1;
  const collected: SalesOrderCommissionFact[] = [];
  let cursor: { orderDate: string; orderId: string } | undefined;
  let truncated = false;
  let nonEmptyPages = 0;

  for (let page = 0; page < maxScanPages; page += 1) {
    const res = await safeCrossAppQuery<SalesOrderCommissionFactsResult>(
      ctx,
      'crm.sales_order.commission_facts',
      { ...queryBase, ...(cursor !== undefined ? { cursor } : {}) },
    );
    if (!res.ok) {
      return { ok: false };
    }
    const kept =
      skipOrderIds !== undefined && skipOrderIds.size > 0
        ? res.value.items.filter((item) => !skipOrderIds.has(item.orderId.toLowerCase()))
        : res.value.items;
    if (kept.length > 0) {
      collected.push(...kept);
      nonEmptyPages += 1;
    }
    truncated = res.value.truncated;
    if (!truncated || res.value.items.length === 0 || nonEmptyPages >= maxCollectedPages) {
      break;
    }
    const last = res.value.items[res.value.items.length - 1]!;
    cursor = { orderDate: last.orderDate, orderId: last.orderId };
  }

  return { ok: true, items: collected, truncated };
}

async function loadOrderedCommissionCreatedAt(
  trx: Trx,
  orgId: string,
  legalEntityId: string,
  employeeId: string,
  periodMonth: string,
): Promise<string> {
  const row = await sql<{ ts: string }>`
    SELECT GREATEST(
      pg_catalog.clock_timestamp(),
      COALESCE(
        (
          SELECT MAX(c.created_at) + interval '1 microsecond'
            FROM ludy_hr.commission_statement_line c
           WHERE c.org_id = ${orgId}::uuid
             AND c.legal_entity_id = ${legalEntityId}::uuid
             AND c.employee_id = ${employeeId}::uuid
             AND c.period_month = ${periodMonth}
        ),
        pg_catalog.clock_timestamp()
      )
    )::text AS ts
  `.execute(trx);
  return row.rows[0]!.ts;
}

async function readHrCommissionAiGates(ctx: QueryContext): Promise<{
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

function resolveBestPlanFromRows(
  plans: readonly RawCommissionPlanRow[],
  employeeId: string,
  departmentId: string | null,
  refDate: string,
): RawCommissionPlanRow | null {
  const effective = plans.filter((p) => p.active && isPlanEffectiveOn(p, refDate));
  const empMatch = effective.find((p) => p.employee_id === employeeId);
  if (empMatch) return empMatch;
  if (departmentId !== null) {
    const deptMatch = effective.find(
      (p) => p.employee_id === null && p.department_id === departmentId,
    );
    if (deptMatch) return deptMatch;
  }
  const defaultMatch = effective.find(
    (p) => p.employee_id === null && p.department_id === null && p.is_default,
  );
  if (defaultMatch) return defaultMatch;
  return effective.find((p) => p.employee_id === null && p.department_id === null) ?? null;
}

function fallbackMeta(
  crmUnavailable: boolean,
  financeOff: boolean,
  financeDenied: boolean,
): {
  fallbackMode: HrCommissionFallbackMode;
  fallbackSuggestions: Array<'confirmed_order' | 'manual_batch'>;
} {
  if (crmUnavailable || financeDenied) {
    return { fallbackMode: 'manual_batch_only', fallbackSuggestions: ['manual_batch'] };
  }
  if (financeOff) {
    return {
      fallbackMode: 'confirmed_order_only',
      fallbackSuggestions: ['confirmed_order', 'manual_batch'],
    };
  }
  return { fallbackMode: 'live', fallbackSuggestions: [] };
}

interface ResolvedAttributionLine {
  preview: HrCommissionPreviewLine;
  employeeId: string | null;
  departmentId: string | null;
  planId: string | null;
  planRule: {
    presetKind: HrCommissionPresetKindValue;
    flatRatePct: string | null;
    tiers: readonly CommissionTier[];
  };
  order: SalesOrderCommissionFact;
  grossRevenueVnd: string;
  quotaTargetVnd: string | null;
  settlementState: HrCommissionSettlementStateValue;
}

interface AttributionPlanResult {
  legalEntityId: string;
  periodMonth: string;
  crmUnavailable: boolean;
  financeUnavailable: boolean;
  quotaLoaded: boolean;
  truncated: boolean;
  fallbackMode: HrCommissionFallbackMode;
  fallbackSuggestions: Array<'confirmed_order' | 'manual_batch'>;
  items: ResolvedAttributionLine[];
  eligibleCount: number;
  alreadyAttributedCount: number;
  skippedUnmappedCount: number;
  skippedIneligibleCount: number;
  totalProjectedCommissionVnd: string;
}

async function buildCommissionAttributionPlan(
  ctx: QueryContext,
  params: {
    legalEntityId: string;
    periodMonth: string;
    planId?: string | undefined;
    recognitionBasisOverride?: HrCommissionRecognitionBasisValue | undefined;
    limit: number;
    paginateAll?: boolean | undefined;
  },
): Promise<AttributionPlanResult> {
  const {
    legalEntityId,
    periodMonth,
    planId,
    recognitionBasisOverride,
    limit,
    paginateAll = false,
  } = params;

  let explicitPlan: RawCommissionPlanRow | null = null;
  if (planId !== undefined) {
    const fetched = await ctx.trx
      .selectFrom('ludy_hr.commission_plan')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', planId)
      .executeTakeFirst();
    if (!fetched || fetched.legal_entity_id !== legalEntityId || !fetched.active) {
      throw planNotFound();
    }
    explicitPlan = fetched;
  }

  const [employees, activePlans, periodLines, attributedOrderRows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'user_id', 'display_name', 'department_id', 'status', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('user_id', 'is not', null)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.commission_plan')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('active', '=', true)
      .orderBy('created_at', 'desc')
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.commission_statement_line')
      .select(['employee_id', 'source_order_id', 'eligible_revenue_vnd'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('period_month', '=', periodMonth)
      .where('line_kind', '=', 'commission')
      .where('status', 'in', ['draft', 'approved'])
      .execute(),
    // Re-collection after a 100% approved clawback is intentionally handled via a manual
    // adjustment line (without source_order_id) because commission_statement_line_order_uq
    // enforces at most one active commission row per (entity, employee, source_order_id).
    ctx.trx
      .selectFrom('ludy_hr.commission_statement_line')
      .select(['source_order_id', 'order_date'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('source_order_id', 'is not', null)
      .where('line_kind', '=', 'commission')
      .where('status', 'in', ['draft', 'approved'])
      .execute(),
  ]);

  const periodStart = `${periodMonth}-01`;
  const periodEnd = monthEndDate(periodMonth);
  const lookbackStart = monthsBackStartDate(periodMonth, COLLECTED_131_LOOKBACK_MONTHS);
  const lookbackEnd = previousMonthEndDate(periodMonth);

  const defaultPreset = VN_SME_COMMISSION_PRESETS[0]!;
  // Only skip collected_131 lookbacks when active org-wide plans cover the entire
  // [lookbackStart, periodEnd] window without gaps; otherwise uncovered dates fall back
  // to defaultPreset (collected_131) in resolveBestPlanFromRows().
  const hasOrgDefaultPlan = orgPlansCoverWindow(
    activePlans as RawCommissionPlanRow[],
    lookbackStart,
    periodEnd,
  );
  const planRequiresCollected131 = explicitPlan
    ? explicitPlan.recognition_basis === 'collected_131'
    : !hasOrgDefaultPlan ||
      activePlans.some((p) => p.recognition_basis === 'collected_131');
  const usesCollected131 =
    recognitionBasisOverride === 'collected_131' ||
    (recognitionBasisOverride === undefined && planRequiresCollected131);

  const alreadyAttributedOrderIds = new Set<string>();
  const lookbackAttributedRawIds: string[] = [];
  for (const row of attributedOrderRows) {
    if (row.source_order_id !== null) {
      const lower = row.source_order_id.toLowerCase();
      if (!alreadyAttributedOrderIds.has(lower)) {
        alreadyAttributedOrderIds.add(lower);
        const od = row.order_date === null ? null : iso(row.order_date);
        if (od === null || (od >= lookbackStart && od <= lookbackEnd)) {
          lookbackAttributedRawIds.push(row.source_order_id);
        }
      }
    }
  }

  const activeEmployeeByUserId = new Map<
    string,
    { id: string; userId: string; displayName: string; departmentId: string | null }
  >();
  const inactiveUserIds = new Set<string>();
  for (const e of employees) {
    if (!e.user_id) continue;
    if (e.erased_at === null && e.status === 'active') {
      activeEmployeeByUserId.set(e.user_id, {
        id: e.id,
        userId: e.user_id,
        displayName: e.display_name,
        departmentId: e.department_id,
      });
    } else {
      inactiveUserIds.add(e.user_id);
    }
  }

  // Always read the current period first so prior-month volume never starves current-month orders.
  const currentRes = await fetchCommissionFactsWindow(
    ctx,
    {
      periodMonth,
      issuerEntityId: legalEntityId,
      includeCancelled: true,
      limit,
    },
    paginateAll,
  );

  if (!currentRes.ok) {
    const fb = fallbackMeta(true, false, false);
    return {
      legalEntityId,
      periodMonth,
      crmUnavailable: true,
      financeUnavailable: false,
      quotaLoaded: false,
      truncated: false,
      ...fb,
      items: [],
      eligibleCount: 0,
      alreadyAttributedCount: 0,
      skippedUnmappedCount: 0,
      skippedIneligibleCount: 0,
      totalProjectedCommissionVnd: '0',
    };
  }

  const currentOrderIdSet = new Set<string>(
    currentRes.items.map((item) => item.orderId.toLowerCase()),
  );
  let priorItems: SalesOrderCommissionFact[] = [];
  let priorTruncated = false;
  let periodActivityFailureReason: 'off' | 'denied' | null = null;
  const linkedOwnerUserIds = [...activeEmployeeByUserId.keys()];
  if (usesCollected131 && linkedOwnerUserIds.length > 0) {
    // Query Finance first for orders whose sale invoice or customer AR 131 receipt occurred
    // during periodMonth. This avoids scanning thousands of unpaid historical CRM orders
    // while capturing every prior-month order that could transition to paid in periodMonth.
    const candidateOrderIds: string[] = [];
    const seenCandidates = new Set<string>();
    const excludeSlice =
      lookbackAttributedRawIds.length > 0
        ? lookbackAttributedRawIds.slice(0, SALES_ORDER_PERIOD_ACTIVITY_MAX)
        : undefined;
    const maxActivityPages = paginateAll ? 5 : 1;
    const activityPageLimit = paginateAll
      ? SALES_ORDER_PERIOD_ACTIVITY_MAX
      : Math.min(limit, SALES_ORDER_PERIOD_ACTIVITY_MAX);
    let afterOrderId: string | undefined;
    let activityTruncated = false;

    for (let page = 0; page < maxActivityPages; page += 1) {
      const activityRes = await safeCrossAppQuery<SalesOrderPeriodActivity>(
        ctx,
        'finance.sales_order.period_activity',
        {
          legalEntityId,
          fromDate: periodStart,
          toDate: periodEnd,
          ...(excludeSlice !== undefined ? { excludeOrderIds: excludeSlice } : {}),
          ...(afterOrderId !== undefined ? { afterOrderId } : {}),
          limit: activityPageLimit,
        },
      );
      if (!activityRes.ok) {
        periodActivityFailureReason = activityRes.reason;
        activityTruncated = false;
        candidateOrderIds.length = 0;
        break;
      }
      for (const oid of activityRes.value.orderIds) {
        const lower = oid.toLowerCase();
        if (
          currentOrderIdSet.has(lower) ||
          alreadyAttributedOrderIds.has(lower) ||
          seenCandidates.has(lower)
        ) {
          continue;
        }
        seenCandidates.add(lower);
        candidateOrderIds.push(oid);
      }
      activityTruncated = activityRes.value.truncated;
      if (!activityTruncated || activityRes.value.orderIds.length === 0) {
        break;
      }
      afterOrderId = activityRes.value.orderIds[activityRes.value.orderIds.length - 1];
    }

    priorTruncated = activityTruncated;

    if (candidateOrderIds.length > 0) {
      for (const chunk of chunkArray(candidateOrderIds, CRM_SALES_ORDER_COMMISSION_FACTS_MAX)) {
        const priorRes = await safeCrossAppQuery<SalesOrderCommissionFactsResult>(
          ctx,
          'crm.sales_order.commission_facts',
          {
            orderIds: chunk,
            fromDate: lookbackStart,
            toDate: lookbackEnd,
            issuerEntityId: legalEntityId,
            includeCancelled: false,
            ...(linkedOwnerUserIds.length <= 500 ? { ownerUserIds: linkedOwnerUserIds } : {}),
            limit: CRM_SALES_ORDER_COMMISSION_FACTS_MAX,
          },
        );
        if (!priorRes.ok) {
          const fb = fallbackMeta(true, false, false);
          return {
            legalEntityId,
            periodMonth,
            crmUnavailable: true,
            financeUnavailable: false,
            quotaLoaded: false,
            truncated: false,
            ...fb,
            items: [],
            eligibleCount: 0,
            alreadyAttributedCount: 0,
            skippedUnmappedCount: 0,
            skippedIneligibleCount: 0,
            totalProjectedCommissionVnd: '0',
          };
        }
        priorItems.push(...priorRes.value.items);
      }
    }
  }

  const seenOrderIds = new Set<string>();
  const orders: SalesOrderCommissionFact[] = [];
  for (const row of [...priorItems, ...currentRes.items]) {
    const lower = row.orderId.toLowerCase();
    if (seenOrderIds.has(lower)) continue;
    seenOrderIds.add(lower);
    orders.push(row);
  }
  orders.sort((a, b) =>
    a.orderDate !== b.orderDate
      ? a.orderDate.localeCompare(b.orderDate)
      : a.orderId.localeCompare(b.orderId),
  );
  const truncated = currentRes.truncated || priorTruncated;

  const deptIds = [
    ...new Set(
      [...activeEmployeeByUserId.values()]
        .map((e) => e.departmentId)
        .filter((d): d is string => d !== null),
    ),
  ];
  const deptNames = await loadDepartmentNameMap(ctx.trx, ctx.orgId, deptIds);

  const runningCumulativeByEmp = new Map<string, ReturnType<typeof money>>();
  for (const row of periodLines) {
    const prev = runningCumulativeByEmp.get(row.employee_id) ?? ZERO;
    runningCumulativeByEmp.set(row.employee_id, prev.plus(money(row.eligible_revenue_vnd)));
  }

  // Always probe Finance 131 as of period end so:
  // 1. financeUnavailable is accurate even under confirmed_order / apps_off fallback,
  // 2. confirmed_order lines record period-end AR 131 settlement_state for Ly's unpaid-order check,
  // 3. late-generated historical periods never pull post-period receipts into an earlier PIT month.
  const confirmedOrderIds = orders.filter((o) => o.status === 'confirmed').map((o) => o.orderId);
  const financeLookup =
    confirmedOrderIds.length > 0
      ? await loadFinanceSettlementsForOrders(ctx, confirmedOrderIds, periodEnd)
      : {
          available: periodActivityFailureReason === null,
          reason: periodActivityFailureReason,
          byOrderId: new Map<string, SalesOrderSettlementItem>(),
        };
  const periodEndFinanceUnavailable = !financeLookup.available;
  const periodEndFinanceOff = periodEndFinanceUnavailable && financeLookup.reason === 'off';
  const periodEndFinanceDenied = periodEndFinanceUnavailable && financeLookup.reason === 'denied';

  // Allow bypassing a collected_131 plan via recognitionBasisOverride='confirmed_order' ONLY
  // when the Finance app is actually off (MODULE_OFF), never when Finance is live or when the
  // caller has a partial legal-entity scope (SIGNAL_PARTIAL_VIEW_CODE / FORBIDDEN).
  if (
    recognitionBasisOverride === 'confirmed_order' &&
    planRequiresCollected131 &&
    !periodEndFinanceOff
  ) {
    if (periodEndFinanceDenied) {
      throw new DomainError(
        SIGNAL_PARTIAL_VIEW_CODE,
        403,
        'Bạn chỉ có quyền xem một phần sổ sách nên không được bỏ qua điều kiện đã thu tiền 131',
      );
    }
    throw new DomainError(
      'VALIDATION',
      422,
      'Chỉ được chuyển sang chế độ đơn hàng xác nhận (confirmed_order) khi ứng dụng Kế toán đang tắt',
    );
  }

  // For prior-month orders paid by periodEnd, verify they were NOT already paid as of
  // previousMonthEndDate(periodMonth) so an ungenerated/skipped earlier month's already-paid
  // order never shifts into a later PIT period.
  const paidPriorMonthOrderIds = !periodEndFinanceUnavailable
    ? orders
        .filter(
          (o) =>
            o.orderDate < periodStart &&
            o.status === 'confirmed' &&
            !alreadyAttributedOrderIds.has(o.orderId.toLowerCase()) &&
            isOrderFullyCollected131(o, financeLookup.byOrderId.get(o.orderId.toLowerCase())),
        )
        .map((o) => o.orderId)
    : [];
  const priorEndFinanceLookup =
    paidPriorMonthOrderIds.length > 0
      ? await loadFinanceSettlementsForOrders(ctx, paidPriorMonthOrderIds, lookbackEnd)
      : { available: true, reason: null, byOrderId: new Map<string, SalesOrderSettlementItem>() };
  // If Finance becomes unavailable mid-transaction (e.g., tenant.apps_off toggled or partial
  // view denied across period_activity, periodEnd, and lookbackEnd queries), keep prior-month
  // attribution fail-closed while surfacing financeUnavailable and matching fallback metadata so
  // operators know prior-month late-collected orders were skipped (#11068).
  const priorEndFinanceUnavailable = !priorEndFinanceLookup.available;
  const financeUnavailable =
    periodEndFinanceUnavailable ||
    priorEndFinanceUnavailable ||
    periodActivityFailureReason !== null;
  const financeDenied =
    periodEndFinanceDenied ||
    (priorEndFinanceUnavailable && priorEndFinanceLookup.reason === 'denied') ||
    periodActivityFailureReason === 'denied';
  const financeOff =
    !financeDenied &&
    (periodEndFinanceOff ||
      (priorEndFinanceUnavailable && priorEndFinanceLookup.reason === 'off') ||
      periodActivityFailureReason === 'off');

  const needsQuota =
    (explicitPlan !== null && explicitPlan.preset_kind === 'quota_attainment') ||
    (explicitPlan === null && activePlans.some((p) => p.preset_kind === 'quota_attainment'));
  let quotaLoaded = false;
  const quotaTargetByUserId = new Map<string, string>();
  if (needsQuota) {
    const quotaRes = await safeCrossAppQuery<SalesTargetProgress>(
      ctx,
      'crm.sales_target.progress',
      { periodKind: 'month', periodStart: `${periodMonth}-01` },
    );
    if (quotaRes.ok) {
      quotaLoaded = true;
      for (const m of quotaRes.value.members) {
        if (m.userId !== null && m.targetAmount !== null) {
          quotaTargetByUserId.set(m.userId, m.targetAmount);
        }
      }
    }
  }

  const items: ResolvedAttributionLine[] = [];
  let eligibleCount = 0;
  let alreadyAttributedCount = 0;
  let skippedUnmappedCount = 0;
  let skippedIneligibleCount = 0;
  let totalProjected = ZERO;

  for (const order of orders) {
    // Self-service landing-page orders awaiting confirmation are never commissionable (#12504).
    if (order.status !== 'confirmed' && order.status !== 'cancelled') {
      continue;
    }
    // Stage 39C commission calculation is VND-only; skip non-VND orders rather than summing foreign amounts as VND.
    if ((order.currency ?? 'VND').trim().toUpperCase() !== 'VND') {
      continue;
    }
    const orderIdLower = order.orderId.toLowerCase();
    const isPriorMonthOrder = order.orderDate < periodStart;
    // Self-service landing-page orders have no deal owner by default; never credit the landing-page builder via createdBy (#12504).
    const repUserId = order.ownerUserId ?? (order.sourceChannel === 'landing_page' ? null : order.createdBy);
    const emp = repUserId ? activeEmployeeByUserId.get(repUserId) : undefined;
    const planRow =
      explicitPlan ??
      (emp
        ? resolveBestPlanFromRows(
            activePlans as RawCommissionPlanRow[],
            emp.id,
            emp.departmentId,
            order.orderDate,
          )
        : null);

    const recognitionBasis: HrCommissionRecognitionBasisValue =
      recognitionBasisOverride ?? planRow?.recognition_basis ?? defaultPreset.recognitionBasis;

    // For prior-month orders fetched under the collected_131 lookback window, only include
    // late-collected AR 131 orders that became paid DURING periodMonth (not already paid by
    // previousMonthEndDate(periodMonth)) and have never been attributed yet.
    if (isPriorMonthOrder) {
      const priorSettlement = !periodEndFinanceUnavailable
        ? financeLookup.byOrderId.get(orderIdLower)
        : undefined;
      const alreadyPaidBeforePeriod =
        !priorEndFinanceLookup.available ||
        isOrderFullyCollected131(order, priorEndFinanceLookup.byOrderId.get(orderIdLower));
      if (
        order.status !== 'confirmed' ||
        recognitionBasis !== 'collected_131' ||
        alreadyAttributedOrderIds.has(orderIdLower) ||
        !isOrderFullyCollected131(order, priorSettlement) ||
        alreadyPaidBeforePeriod
      ) {
        continue;
      }
    }

    const revenueBasis: HrCommissionRevenueBasisValue =
      planRow?.revenue_basis ?? defaultPreset.revenueBasis;
    const grossRevenueVnd = normalizeStage6bMoney(
      revenueBasis === 'total_incl_vat' ? order.total : order.subtotal,
    );
    const planRule = planRow
      ? {
          presetKind: planRow.preset_kind,
          flatRatePct: planRow.flat_rate_pct,
          tiers: parseTiersJson(planRow.tiers_json) as readonly CommissionTier[],
        }
      : {
          presetKind: defaultPreset.presetKind,
          flatRatePct: defaultPreset.flatRatePct,
          tiers: defaultPreset.tiers,
        };
    const quotaTargetVnd = repUserId ? (quotaTargetByUserId.get(repUserId) ?? null) : null;

    let settlementState: HrCommissionSettlementStateValue = 'confirmed_order';
    let skipReason: HrCommissionPreviewSkipReason | null = null;
    let alreadyAttributed = false;

    if (order.status === 'cancelled') {
      settlementState = 'cancelled';
      skipReason = 'cancelled';
    } else if (!emp) {
      settlementState = !periodEndFinanceUnavailable
        ? (financeLookup.byOrderId.get(orderIdLower)?.state ?? 'not_invoiced')
        : 'confirmed_order';
      skipReason =
        repUserId !== null && inactiveUserIds.has(repUserId)
          ? 'inactive_employee'
          : 'unmapped_owner';
    } else if (
      explicitPlan !== null &&
      (!isPlanEffectiveOn(explicitPlan, order.orderDate) ||
        !planAppliesToEmployee(explicitPlan, emp.id, emp.departmentId) ||
        (!periodEndFinanceOff &&
          explicitPlan.recognition_basis !== 'collected_131' &&
          (() => {
            const bestPlan = resolveBestPlanFromRows(
              activePlans as RawCommissionPlanRow[],
              emp.id,
              emp.departmentId,
              order.orderDate,
            );
            return (
              bestPlan !== null &&
              bestPlan.id !== explicitPlan.id &&
              bestPlan.recognition_basis === 'collected_131'
            );
          })()))
    ) {
      settlementState = !periodEndFinanceUnavailable
        ? (financeLookup.byOrderId.get(orderIdLower)?.state ?? 'not_invoiced')
        : 'confirmed_order';
      skipReason = 'plan_not_applicable';
    } else if (alreadyAttributedOrderIds.has(orderIdLower)) {
      alreadyAttributed = true;
      settlementState = !periodEndFinanceUnavailable
        ? (financeLookup.byOrderId.get(orderIdLower)?.state ?? 'not_invoiced')
        : 'confirmed_order';
      skipReason = 'already_attributed';
    } else if (recognitionBasis === 'manual_batch') {
      settlementState = 'manual';
      skipReason = 'manual_only_plan';
    } else if (recognitionBasis === 'collected_131') {
      if (periodEndFinanceUnavailable) {
        settlementState = 'not_invoiced';
        skipReason = 'finance_unavailable';
      } else {
        const settlement = financeLookup.byOrderId.get(orderIdLower);
        if (isOrderFullyCollected131(order, settlement)) {
          settlementState = 'paid';
        } else {
          // A paid partial deposit invoice (< order.total) is not full collection: record as
          // partly_paid and mark unpaid_131 so 100% commission is never paid on a deposit alone.
          settlementState =
            settlement?.state === 'paid' ? 'partly_paid' : (settlement?.state ?? 'not_invoiced');
          skipReason = 'unpaid_131';
        }
      }
    } else {
      // confirmed_order: record real Finance 131 state when Finance is available,
      // falling back to 'confirmed_order' only when Finance is unavailable.
      if (periodEndFinanceUnavailable) {
        settlementState = 'confirmed_order';
      } else {
        const settlement = financeLookup.byOrderId.get(orderIdLower);
        settlementState = settlement?.state ?? 'not_invoiced';
      }
    }

    if (
      skipReason === null &&
      emp !== undefined &&
      planRule.presetKind === 'quota_attainment' &&
      (quotaTargetVnd === null || money(quotaTargetVnd).lessThanOrEqualTo(ZERO))
    ) {
      skipReason = 'missing_quota';
    }

    const eligible = skipReason === null && emp !== undefined;
    let eligibleRevenueVnd = grossRevenueVnd;
    let quotaAttainmentPct: string | null = null;
    let effectiveRatePct = '0.000';
    let commissionAmountVnd = '0';

    if (eligible && emp) {
      const priorDec = runningCumulativeByEmp.get(emp.id) ?? ZERO;
      const calc = calculateSalesCommission({
        plan: planRule,
        grossRevenueVnd,
        splitPct: '100',
        priorCumulativeRevenueVnd: priorDec.toDecimalPlaces(2).toFixed(),
        quotaTargetVnd,
      });
      eligibleRevenueVnd = calc.eligibleRevenueVnd;
      quotaAttainmentPct = clampQuotaAttainmentPct(calc.quotaAttainmentPct);
      effectiveRatePct = calc.effectiveRatePct;
      commissionAmountVnd = calc.commissionAmountVnd;
      runningCumulativeByEmp.set(emp.id, priorDec.plus(money(calc.eligibleRevenueVnd)));
      eligibleCount += 1;
      totalProjected = totalProjected.plus(money(calc.commissionAmountVnd));
    } else if (skipReason === 'already_attributed') {
      alreadyAttributedCount += 1;
    } else if (skipReason === 'unmapped_owner' || skipReason === 'inactive_employee') {
      skippedUnmappedCount += 1;
    } else {
      skippedIneligibleCount += 1;
    }

    const preview: HrCommissionPreviewLine = {
      sourceOrderId: order.orderId,
      sourceOrderNumber: order.orderNumber,
      sourceDealId: order.dealId,
      orderDate: order.orderDate,
      employeeId: emp?.id ?? null,
      employeeName: emp?.displayName ?? null,
      departmentId: emp?.departmentId ?? null,
      departmentName: emp?.departmentId ? (deptNames.get(emp.departmentId)?.name ?? null) : null,
      planId: planRow?.id ?? null,
      planName: planRow?.name ?? null,
      recognitionBasis,
      revenueBasis,
      settlementState,
      grossRevenueVnd,
      splitPct: '100.000',
      eligibleRevenueVnd,
      quotaTargetVnd,
      quotaAttainmentPct,
      effectiveRatePct,
      commissionAmountVnd,
      alreadyAttributed,
      eligible,
      skipReason,
    };

    items.push({
      preview,
      employeeId: emp?.id ?? null,
      departmentId: emp?.departmentId ?? null,
      planId: planRow?.id ?? null,
      planRule,
      order,
      grossRevenueVnd,
      quotaTargetVnd,
      settlementState,
    });
  }

  const fb = fallbackMeta(false, financeOff, financeDenied);
  return {
    legalEntityId,
    periodMonth,
    crmUnavailable: false,
    financeUnavailable,
    quotaLoaded,
    truncated,
    ...fb,
    items,
    eligibleCount,
    alreadyAttributedCount,
    skippedUnmappedCount,
    skippedIneligibleCount,
    totalProjectedCommissionVnd: totalProjected.isZero() ? '0' : totalProjected.toFixed(0),
  };
}

export const commissionStatementPreview = defineQuery({
  name: 'hr.commission.statement.preview',
  input: zHrCommissionStatementPreview,
  access: MANAGERS,
  handler: async (ctx, input): Promise<HrCommissionStatementPreviewResult> => {
    userOf(ctx.actor);
    const legalEntityId = await resolveEntity(ctx, input.legalEntityId);
    await assertLegalEntityAllowed(ctx, legalEntityId);
    const plan = await buildCommissionAttributionPlan(ctx, {
      legalEntityId,
      periodMonth: input.periodMonth,
      planId: input.planId,
      recognitionBasisOverride: input.recognitionBasisOverride,
      limit: input.limit,
    });
    return {
      legalEntityId: plan.legalEntityId,
      periodMonth: plan.periodMonth,
      crmUnavailable: plan.crmUnavailable,
      financeUnavailable: plan.financeUnavailable,
      quotaLoaded: plan.quotaLoaded,
      truncated: plan.truncated,
      fallbackMode: plan.fallbackMode,
      fallbackSuggestions: plan.fallbackSuggestions,
      lines: plan.items.map((i) => i.preview),
      eligibleCount: plan.eligibleCount,
      alreadyAttributedCount: plan.alreadyAttributedCount,
      skippedUnmappedCount: plan.skippedUnmappedCount,
      skippedIneligibleCount: plan.skippedIneligibleCount,
      totalProjectedCommissionVnd: plan.totalProjectedCommissionVnd,
    };
  },
});

export const commissionStatementGenerate = defineCommand({
  name: 'hr.commission.statement.generate',
  input: zHrCommissionStatementGenerate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'commission_statement_line', [
      'id',
      'legal_entity_id',
      'period_month',
      'employee_id',
      'plan_id',
      'department_id',
      'line_kind',
      'source_kind',
      'source_order_id',
      'source_order_number',
      'source_deal_id',
      'order_date',
      'settlement_state',
      'split_pct',
      'eligible_revenue_vnd',
      'quota_target_vnd',
      'quota_attainment_pct',
      'effective_rate_pct',
      'commission_amount_vnd',
      'clawback_of_line_id',
      'status',
      'note',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrCommissionStatementGenerateResult> => {
    const callerUserId = userOf(ctx.actor);
    const legalEntityId = await resolveEntity(ctx, input.legalEntityId);
    await assertLegalEntityAllowed(ctx, legalEntityId);
    // Lock the period payroll run FIRST (global lock order level 1, matching runApprove and
    // commissionSyncPayroll) so a concurrent payroll approval cannot freeze the period after
    // assertDraftOrNoPayrollRun while CRM/Finance attribution is running.
    await lockOvertimeRun(ctx.trx, ctx.orgId, legalEntityId, input.periodMonth);
    // Serialize generation per (org, legalEntity) so concurrent runs after a CRM deal owner
    // reassignment never double-attribute the same order across two employees.
    await lockCommissionEntityGenerate(ctx.trx, ctx.orgId, legalEntityId);
    await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, legalEntityId, input.periodMonth);

    const plan = await buildCommissionAttributionPlan(ctx, {
      legalEntityId,
      periodMonth: input.periodMonth,
      planId: input.planId,
      recognitionBasisOverride: input.recognitionBasisOverride,
      limit: 500,
      paginateAll: true,
    });

    if (plan.truncated) {
      throw new DomainError(
        'HR_COMMISSION_ATTRIBUTION_TRUNCATED',
        422,
        'Số lượng đơn hàng vượt giới hạn xử lý tự động; hãy lọc theo chính sách hoặc chia nhỏ kỳ tính hoa hồng',
      );
    }

    const eligibleByEmployee = new Map<string, ResolvedAttributionLine[]>();
    for (const item of plan.items) {
      if (!item.preview.eligible || item.employeeId === null) continue;
      const bucket = eligibleByEmployee.get(item.employeeId) ?? [];
      bucket.push(item);
      eligibleByEmployee.set(item.employeeId, bucket);
    }

    const sortedEmployeeIds = [...eligibleByEmployee.keys()].sort();
    const createdLineIds: string[] = [];
    let skippedDuplicateCount = plan.alreadyAttributedCount;
    let totalCreated = ZERO;

    // Cross-employee, cross-month attributed order guard prevents double payout after CRM
    // deal owner reassignment or across late-collection periods.
    const allAttributedOrderRows = await ctx.trx
      .selectFrom('ludy_hr.commission_statement_line')
      .select(['source_order_id'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('source_order_id', 'is not', null)
      .where('line_kind', '=', 'commission')
      .where('status', 'in', ['draft', 'approved'])
      .execute();
    const entityAttributedOrderIds = new Set<string>(
      allAttributedOrderRows
        .map((r) => r.source_order_id)
        .filter((id): id is string => id !== null)
        .map((id) => id.toLowerCase()),
    );

    for (const employeeId of sortedEmployeeIds) {
      await lockEmployeeErasure(ctx.trx, ctx.orgId, employeeId);
      const emp = await loadActiveEmployeeStatus(ctx.trx, ctx.orgId, employeeId);
      if (!emp || emp.erased_at !== null || emp.status !== 'active' || emp.legal_entity_id !== legalEntityId) {
        continue;
      }
      await lockCommissionEmployeePeriod(ctx.trx, ctx.orgId, employeeId, input.periodMonth);

      const existingRows = await ctx.trx
        .selectFrom('ludy_hr.commission_statement_line')
        .select(['source_order_id', 'eligible_revenue_vnd'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('employee_id', '=', employeeId)
        .where('period_month', '=', input.periodMonth)
        .where('line_kind', '=', 'commission')
        .where('status', 'in', ['draft', 'approved'])
        .execute();

      let runningCum = ZERO;
      for (const row of existingRows) {
        if (row.source_order_id !== null) {
          entityAttributedOrderIds.add(row.source_order_id.toLowerCase());
        }
        runningCum = runningCum.plus(money(row.eligible_revenue_vnd));
      }

      const empItems = eligibleByEmployee.get(employeeId) ?? [];
      for (const item of empItems) {
        const orderIdLower = item.order.orderId.toLowerCase();
        if (entityAttributedOrderIds.has(orderIdLower)) {
          skippedDuplicateCount += 1;
          continue;
        }
        if (
          item.planRule.presetKind === 'quota_attainment' &&
          (item.quotaTargetVnd === null || money(item.quotaTargetVnd).lessThanOrEqualTo(ZERO))
        ) {
          continue;
        }

        const calc = calculateSalesCommission({
          plan: item.planRule,
          grossRevenueVnd: item.grossRevenueVnd,
          splitPct: '100',
          priorCumulativeRevenueVnd: runningCum.toDecimalPlaces(2).toFixed(),
          quotaTargetVnd: item.quotaTargetVnd,
        });

        const orderedCreatedAt = await loadOrderedCommissionCreatedAt(
          ctx.trx,
          ctx.orgId,
          legalEntityId,
          employeeId,
          input.periodMonth,
        );

        const inserted = await ctx.trx
          .insertInto('ludy_hr.commission_statement_line')
          .values({
            org_id: ctx.orgId,
            legal_entity_id: legalEntityId,
            period_month: input.periodMonth,
            employee_id: employeeId,
            plan_id: item.planId,
            department_id: emp.department_id,
            line_kind: 'commission',
            source_kind: 'crm_sales_order',
            source_order_id: item.order.orderId,
            source_order_number: item.order.orderNumber,
            source_deal_id: item.order.dealId,
            order_date: item.order.orderDate,
            settlement_state: item.settlementState,
            split_pct: calc.splitPct,
            eligible_revenue_vnd: calc.eligibleRevenueVnd,
            quota_target_vnd: calc.quotaTargetVnd,
            quota_attainment_pct: clampQuotaAttainmentPct(calc.quotaAttainmentPct),
            effective_rate_pct: calc.effectiveRatePct,
            commission_amount_vnd: calc.commissionAmountVnd,
            clawback_of_line_id: null,
            status: 'draft',
            note: input.note ?? null,
            created_by: callerUserId,
            created_at: orderedCreatedAt,
            updated_at: ctx.now,
          })
          .onConflict((oc) => oc.doNothing())
          .returning(['id'])
          .executeTakeFirst();

        if (!inserted) {
          skippedDuplicateCount += 1;
          continue;
        }

        entityAttributedOrderIds.add(orderIdLower);
        runningCum = runningCum.plus(money(calc.eligibleRevenueVnd));
        createdLineIds.push(inserted.id);
        totalCreated = totalCreated.plus(money(calc.commissionAmountVnd));

        await emitCommissionApprovalWaiting(ctx, {
          lineId: inserted.id,
          legalEntityId,
          departmentId: emp.department_id,
        });
      }
    }

    ctx.audit({
      legalEntityId,
      periodMonth: input.periodMonth,
      createdCount: createdLineIds.length,
      skippedDuplicateCount,
      skippedUnmappedCount: plan.skippedUnmappedCount,
      skippedIneligibleCount: plan.skippedIneligibleCount,
      crmUnavailable: plan.crmUnavailable,
      financeUnavailable: plan.financeUnavailable,
    });

    return {
      legalEntityId,
      periodMonth: input.periodMonth,
      crmUnavailable: plan.crmUnavailable,
      financeUnavailable: plan.financeUnavailable,
      quotaLoaded: plan.quotaLoaded,
      truncated: plan.truncated,
      fallbackMode: plan.fallbackMode,
      fallbackSuggestions: plan.fallbackSuggestions,
      createdCount: createdLineIds.length,
      createdLineIds,
      skippedDuplicateCount,
      skippedUnmappedCount: plan.skippedUnmappedCount,
      skippedIneligibleCount: plan.skippedIneligibleCount,
      totalCreatedCommissionVnd: totalCreated.isZero() ? '0' : totalCreated.toFixed(0),
    };
  },
});

function monthsWindow(anchorMonth: string, count: number): string[] {
  const result: string[] = [];
  let cursor = anchorMonth;
  for (let i = 0; i < count; i += 1) {
    result.push(cursor);
    cursor = previousMonth(cursor);
  }
  return result;
}

export const commissionClawbackScan = defineQuery({
  name: 'hr.commission.clawback.scan',
  input: zHrCommissionClawbackScan,
  access: MANAGERS,
  handler: async (ctx, input): Promise<HrCommissionClawbackScanResult> => {
    userOf(ctx.actor);
    const legalEntityId = await resolveEntity(ctx, input.legalEntityId);
    await assertLegalEntityAllowed(ctx, legalEntityId);

    const anchorMonth = input.periodMonth ?? vietnamToday(new Date()).slice(0, 7);
    const allowedMonths = monthsWindow(anchorMonth, input.lookbackMonths);

    // Keyset-paginate approved CRM commission lines in batches of 500 (up to 5,000 rows)
    // so large lookback windows never silently drop older orders beyond a single 500-row cap.
    const CLAWBACK_SCAN_BATCH_SIZE = 500;
    const CLAWBACK_SCAN_MAX_BATCHES = 10;
    const approvedLines: Array<{
      id: string;
      period_month: string;
      employee_id: string;
      department_id: string | null;
      source_order_id: string | null;
      source_order_number: string | null;
      settlement_state: HrCommissionSettlementStateValue;
      commission_amount_vnd: string;
    }> = [];
    let scanCursor: { periodMonth: string; id: string } | null = null;
    for (let batch = 0; batch < CLAWBACK_SCAN_MAX_BATCHES; batch += 1) {
      let q = ctx.trx
        .selectFrom('ludy_hr.commission_statement_line')
        .select([
          'id',
          'period_month',
          'employee_id',
          'department_id',
          'source_order_id',
          'source_order_number',
          'settlement_state',
          'commission_amount_vnd',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('source_kind', '=', 'crm_sales_order')
        .where('source_order_id', 'is not', null)
        .where('line_kind', '=', 'commission')
        .where('status', '=', 'approved')
        .where('period_month', 'in', allowedMonths);
      if (scanCursor !== null) {
        q = q.where(
          sql<boolean>`(period_month, id) < (${scanCursor.periodMonth}, ${scanCursor.id}::uuid)`,
        );
      }
      const page = await q
        .orderBy('period_month', 'desc')
        .orderBy('id', 'desc')
        .limit(CLAWBACK_SCAN_BATCH_SIZE)
        .execute();
      approvedLines.push(...page);
      if (page.length < CLAWBACK_SCAN_BATCH_SIZE) break;
      const last = page[page.length - 1]!;
      scanCursor = { periodMonth: last.period_month, id: last.id };
    }

    const positiveLines = approvedLines.filter((r) => money(r.commission_amount_vnd).greaterThan(ZERO));
    if (positiveLines.length === 0) {
      return {
        legalEntityId,
        crmUnavailable: false,
        financeUnavailable: false,
        scannedCount: 0,
        candidates: [],
      };
    }

    const lineIds = positiveLines.map((l) => l.id);
    const orderIds = [
      ...new Set(
        positiveLines
          .map((l) => l.source_order_id)
          .filter((id): id is string => id !== null),
      ),
    ];

    const existingClawbackSourceIds = new Set<string>();
    const crmByOrderId = new Map<string, SalesOrderCommissionFact>();
    let crmAvailable = true;

    const [financeLookup, empNames] = await Promise.all([
      loadFinanceSettlementsForOrders(ctx, orderIds),
      loadEmployeeDisplayNamesForCaller(
        ctx.trx,
        ctx.orgId,
        [legalEntityId],
        [...new Set(positiveLines.map((l) => l.employee_id))],
        true,
      ),
      (async () => {
        for (const chunk of chunkArray(lineIds, CLAWBACK_SCAN_BATCH_SIZE)) {
          const rows = await ctx.trx
            .selectFrom('ludy_hr.commission_statement_line')
            .select(['clawback_of_line_id'])
            .where('org_id', '=', ctx.orgId)
            .where('clawback_of_line_id', 'in', chunk)
            .where('status', 'in', ['draft', 'approved'])
            .execute();
          for (const c of rows) {
            if (c.clawback_of_line_id !== null) existingClawbackSourceIds.add(c.clawback_of_line_id);
          }
        }
      })(),
      (async () => {
        for (const chunk of chunkArray(orderIds, CRM_SALES_ORDER_COMMISSION_FACTS_MAX)) {
          const res = await safeCrossAppQuery<SalesOrderCommissionFactsResult>(
            ctx,
            'crm.sales_order.commission_facts',
            { orderIds: chunk, includeCancelled: true, limit: CRM_SALES_ORDER_COMMISSION_FACTS_MAX },
          );
          if (!res.ok) {
            crmAvailable = false;
            crmByOrderId.clear();
            break;
          }
          for (const item of res.value.items) {
            crmByOrderId.set(item.orderId.toLowerCase(), item);
          }
        }
      })(),
    ]);

    const candidates: HrCommissionClawbackCandidate[] = [];
    for (const line of positiveLines) {
      const orderId = line.source_order_id!;
      const crmFact = crmByOrderId.get(orderId.toLowerCase());
      const finFact = financeLookup.available
        ? financeLookup.byOrderId.get(orderId.toLowerCase())
        : undefined;

      let reason: 'order_cancelled' | 'settlement_reversed' | null = null;
      let suggestedRefundRatioPct = '100.000';

      if (crmFact && crmFact.status === 'cancelled') {
        reason = 'order_cancelled';
        suggestedRefundRatioPct = '100.000';
      } else if (
        financeLookup.available &&
        line.settlement_state === 'paid' &&
        finFact !== undefined &&
        (finFact.state !== 'paid' ||
          (crmFact !== undefined && !isOrderFullyCollected131(crmFact, finFact)))
      ) {
        reason = 'settlement_reversed';
        const billedDec = money(finFact.orderBilledTotal ?? finFact.issuedTotal);
        const openDec = money(finFact.orderOpenAmount ?? finFact.openAmount);
        const collectedDec = billedDec.minus(openDec).greaterThan(ZERO)
          ? billedDec.minus(openDec)
          : ZERO;
        const orderTotalDec = crmFact !== undefined ? money(crmFact.total) : ZERO;
        const baselineDec = orderTotalDec.greaterThan(billedDec) ? orderTotalDec : billedDec;
        const shortfallDec = baselineDec.minus(collectedDec);
        if (
          baselineDec.greaterThan(ZERO) &&
          shortfallDec.greaterThan(ZERO) &&
          shortfallDec.lessThan(baselineDec)
        ) {
          const ratio = shortfallDec.mul(HUNDRED).div(baselineDec).toDecimalPlaces(3);
          suggestedRefundRatioPct = ratio.greaterThan(HUNDRED)
            ? '100.000'
            : ratio.lessThanOrEqualTo(ZERO)
              ? '100.000'
              : ratio.toFixed(3);
        } else {
          suggestedRefundRatioPct = '100.000';
        }
      }

      if (reason === null) continue;
      const cb = calculateCommissionClawback({
        originalCommissionVnd: line.commission_amount_vnd,
        refundRatioPct: suggestedRefundRatioPct,
      });

      const currentSettlementState =
        finFact === undefined
          ? null
          : finFact.state === 'paid' &&
              crmFact !== undefined &&
              !isOrderFullyCollected131(crmFact, finFact)
            ? money(finFact.orderBilledTotal ?? finFact.issuedTotal).greaterThan(ZERO)
              ? 'partly_paid'
              : 'not_invoiced'
            : finFact.state;

      candidates.push({
        sourceLineId: line.id,
        originalPeriodMonth: line.period_month,
        employeeId: line.employee_id,
        employeeName: empNames.get(line.employee_id) ?? null,
        departmentId: line.department_id,
        sourceOrderId: orderId,
        sourceOrderNumber: line.source_order_number,
        originalCommissionAmountVnd: line.commission_amount_vnd,
        reason,
        currentOrderStatus:
          crmFact?.status === 'confirmed' || crmFact?.status === 'cancelled' ? crmFact.status : null,
        currentSettlementState,
        suggestedRefundRatioPct: cb.refundRatioPct,
        suggestedClawbackAmountVnd: cb.clawbackAmountVnd,
        hasExistingClawback: existingClawbackSourceIds.has(line.id),
      });
    }

    return {
      legalEntityId,
      crmUnavailable: !crmAvailable,
      financeUnavailable: !financeLookup.available,
      scannedCount: positiveLines.length,
      candidates,
    };
  },
});

export const commissionClawbackCreate = defineCommand({
  name: 'hr.commission.clawback.create',
  input: zHrCommissionClawbackCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'commission_statement_line', [
      'id',
      'legal_entity_id',
      'period_month',
      'employee_id',
      'plan_id',
      'department_id',
      'line_kind',
      'source_kind',
      'source_order_id',
      'source_order_number',
      'source_deal_id',
      'order_date',
      'settlement_state',
      'split_pct',
      'eligible_revenue_vnd',
      'quota_target_vnd',
      'quota_attainment_pct',
      'effective_rate_pct',
      'commission_amount_vnd',
      'clawback_of_line_id',
      'status',
      'note',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrCommissionClawbackCreateResult> => {
    const callerUserId = userOf(ctx.actor);
    const legalEntityId = await resolveEntity(ctx, input.legalEntityId);
    await assertLegalEntityAllowed(ctx, legalEntityId);

    const uniqueBySource = new Map<string, (typeof input.items)[number]>();
    for (const item of input.items) {
      if (!uniqueBySource.has(item.sourceLineId)) {
        uniqueBySource.set(item.sourceLineId, item);
      }
    }
    const sourceIds = [...uniqueBySource.keys()];

    const preloadedSources = await ctx.trx
      .selectFrom('ludy_hr.commission_statement_line')
      .select(['id', 'employee_id', 'legal_entity_id', 'source_kind', 'source_order_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', sourceIds)
      .execute();
    const preById = new Map(preloadedSources.map((s) => [s.id, s]));
    for (const sourceId of sourceIds) {
      const pre = preById.get(sourceId);
      if (!pre || pre.legal_entity_id !== legalEntityId) {
        throw clawbackSourceInvalid();
      }
    }

    // Best-effort lookup of live CRM order status and Finance 131 settlement state so clawback
    // lines preserve accurate settlement_state (e.g., cancelled vs unpaid/partly_paid/manual).
    const crmSourceOrderIds = [
      ...new Set(
        preloadedSources
          .filter((s) => s.source_kind === 'crm_sales_order' && s.source_order_id !== null)
          .map((s) => s.source_order_id!),
      ),
    ];
    const [crmClawbackFacts, finClawbackFacts] =
      crmSourceOrderIds.length > 0
        ? await Promise.all([
            safeCrossAppQuery<SalesOrderCommissionFactsResult>(
              ctx,
              'crm.sales_order.commission_facts',
              { orderIds: crmSourceOrderIds.slice(0, 500), includeCancelled: true, limit: 500 },
            ),
            loadFinanceSettlementsForOrders(ctx, crmSourceOrderIds),
          ])
        : [
            { ok: false as const },
            { available: false, byOrderId: new Map<string, SalesOrderSettlementItem>() },
          ];
    const crmStatusByOrderId = new Map<string, string>();
    if (crmClawbackFacts.ok) {
      for (const item of crmClawbackFacts.value.items) {
        crmStatusByOrderId.set(item.orderId.toLowerCase(), item.status);
      }
    }

    // Lock the target period payroll run BEFORE assertDraftOrNoPayrollRun and employee locks
    // (global lock order level 1) so a concurrent runApprove cannot close the period mid-write.
    await lockOvertimeRun(ctx.trx, ctx.orgId, legalEntityId, input.periodMonth);
    await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, legalEntityId, input.periodMonth);

    const orderedItems = [...uniqueBySource.values()].sort((a, b) => {
      const empA = preById.get(a.sourceLineId)!.employee_id;
      const empB = preById.get(b.sourceLineId)!.employee_id;
      return empA.localeCompare(empB) || a.sourceLineId.localeCompare(b.sourceLineId);
    });

    const createdLineIds: string[] = [];
    let skippedDuplicateCount = 0;
    let totalClawback = ZERO;

    for (const item of orderedItems) {
      const pre = preById.get(item.sourceLineId)!;
      await lockEmployeeErasure(ctx.trx, ctx.orgId, pre.employee_id);
      const emp = await loadActiveEmployeeStatus(ctx.trx, ctx.orgId, pre.employee_id);
      if (!emp || emp.erased_at !== null || emp.status !== 'active' || emp.legal_entity_id !== legalEntityId) {
        throw employeeInactive();
      }

      // Lock the source commission row BEFORE the target employee-period advisory lock so lock
      // ordering matches commissionSyncPayroll (source-month row locks -> target-month period lock).
      const orig = await ctx.trx
        .selectFrom('ludy_hr.commission_statement_line')
        .select([
          'id',
          'legal_entity_id',
          'period_month',
          'employee_id',
          'plan_id',
          'line_kind',
          'source_kind',
          'source_order_id',
          'source_order_number',
          'source_deal_id',
          'order_date',
          'settlement_state',
          'split_pct',
          'effective_rate_pct',
          'commission_amount_vnd',
          'status',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', item.sourceLineId)
        .forUpdate()
        .executeTakeFirst();

      await lockCommissionEmployeePeriod(ctx.trx, ctx.orgId, emp.id, input.periodMonth);

      if (
        !orig ||
        orig.legal_entity_id !== legalEntityId ||
        orig.employee_id !== emp.id ||
        orig.line_kind !== 'commission' ||
        orig.status !== 'approved' ||
        !money(orig.commission_amount_vnd).greaterThan(ZERO)
      ) {
        throw clawbackSourceInvalid();
      }
      if (input.periodMonth < orig.period_month) {
        throw amountInvalid('Kỳ hoàn trừ không được sớm hơn kỳ hoa hồng gốc');
      }

      const existing = await ctx.trx
        .selectFrom('ludy_hr.commission_statement_line')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('clawback_of_line_id', '=', orig.id)
        .where('status', 'in', ['draft', 'approved'])
        .executeTakeFirst();
      if (existing) {
        skippedDuplicateCount += 1;
        continue;
      }

      let cb: ReturnType<typeof calculateCommissionClawback>;
      try {
        cb = calculateCommissionClawback({
          originalCommissionVnd: orig.commission_amount_vnd,
          refundRatioPct: item.refundRatioPct,
        });
      } catch (err) {
        throw amountInvalid(err instanceof Error ? err.message : 'Tham số hoàn trừ hoa hồng không hợp lệ');
      }
      if (!money(cb.clawbackAmountVnd).lessThan(ZERO)) {
        throw amountInvalid('Số tiền hoàn trừ hoa hồng phải nhỏ hơn 0');
      }

      const orderedCreatedAt = await loadOrderedCommissionCreatedAt(
        ctx.trx,
        ctx.orgId,
        legalEntityId,
        emp.id,
        input.periodMonth,
      );

      let clawbackSettlementState: HrCommissionSettlementStateValue = 'manual';
      if (orig.source_kind === 'crm_sales_order' && orig.source_order_id !== null) {
        const orderKey = orig.source_order_id.toLowerCase();
        if (crmStatusByOrderId.get(orderKey) === 'cancelled') {
          clawbackSettlementState = 'cancelled';
        } else if (finClawbackFacts.available && finClawbackFacts.byOrderId.has(orderKey)) {
          clawbackSettlementState = finClawbackFacts.byOrderId.get(orderKey)!.state;
        } else {
          clawbackSettlementState = orig.settlement_state;
        }
      }

      const inserted = await ctx.trx
        .insertInto('ludy_hr.commission_statement_line')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: legalEntityId,
          period_month: input.periodMonth,
          employee_id: emp.id,
          plan_id: orig.plan_id,
          department_id: emp.department_id,
          line_kind: 'clawback',
          source_kind: orig.source_kind,
          source_order_id: orig.source_order_id,
          source_order_number: orig.source_order_number,
          source_deal_id: orig.source_deal_id,
          order_date: orig.order_date === null ? null : iso(orig.order_date),
          settlement_state: clawbackSettlementState,
          split_pct: orig.split_pct,
          eligible_revenue_vnd: '0',
          quota_target_vnd: null,
          quota_attainment_pct: null,
          effective_rate_pct: orig.effective_rate_pct,
          commission_amount_vnd: cb.clawbackAmountVnd,
          clawback_of_line_id: orig.id,
          status: 'draft',
          note: item.note ?? null,
          created_by: callerUserId,
          created_at: orderedCreatedAt,
          updated_at: ctx.now,
        })
        .onConflict((oc) => oc.doNothing())
        .returning(['id'])
        .executeTakeFirst();

      if (!inserted) {
        skippedDuplicateCount += 1;
        continue;
      }

      createdLineIds.push(inserted.id);
      totalClawback = totalClawback.plus(money(cb.clawbackAmountVnd));

      await emitCommissionApprovalWaiting(ctx, {
        lineId: inserted.id,
        legalEntityId,
        departmentId: emp.department_id,
      });
    }

    ctx.audit({
      legalEntityId,
      periodMonth: input.periodMonth,
      createdCount: createdLineIds.length,
      skippedDuplicateCount,
    });

    return {
      legalEntityId,
      periodMonth: input.periodMonth,
      createdCount: createdLineIds.length,
      skippedDuplicateCount,
      createdLineIds,
      totalClawbackVnd: totalClawback.isZero() ? '0' : totalClawback.toFixed(0),
    };
  },
});

export async function acquireCommissionSyncLocksCore(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  legalEntityId: string,
  periodMonth: string,
): Promise<{ carryoverMonth: string; preLockedEmployeeIds: Set<string> }> {
  // Caller has already acquired lockOvertimeRun(ctx.trx, ctx.orgId, legalEntityId, periodMonth).
  // Find and lock the first open future carryover month in strictly ascending month order
  // (periodMonth < carryoverMonth) BEFORE acquiring lockEmployeeErasure or row locks,
  // serializing cleanly against concurrent hr.payroll.run.approve on carryoverMonth.
  let carryoverMonth = await findFirstOpenCommissionMonth(
    ctx.trx,
    ctx.orgId,
    legalEntityId,
    nextMonth(periodMonth),
  );
  for (let attempt = 0; attempt < 12; attempt += 1) {
    await lockOvertimeRun(ctx.trx, ctx.orgId, legalEntityId, carryoverMonth);
    const verifiedMonth = await findFirstOpenCommissionMonth(
      ctx.trx,
      ctx.orgId,
      legalEntityId,
      carryoverMonth,
    );
    if (verifiedMonth === carryoverMonth) break;
    carryoverMonth = verifiedMonth;
  }

  const carryoverMarker = `CARRYOVER-${periodMonth}`;
  const offsetMarker = `CARRYOVER-OFFSET-${periodMonth}`;

  // Acquire lockEmployeeErasure BEFORE locking commission_statement_line rows FOR UPDATE
  // inside syncDraftPayrollCommissionsForRun so global lock ordering matches employeeErase,
  // commissionClawbackCreate, and commissionStatementApprove (prevents AB-BA deadlocks).
  const [periodEmpRows, carryoverEmpRows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.commission_statement_line')
      .select(['employee_id'])
      .distinct()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('period_month', '=', periodMonth)
      .where('status', 'in', ['draft', 'approved'])
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.commission_statement_line')
      .select(['employee_id'])
      .distinct()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('period_month', '>', periodMonth)
      .where('source_kind', '=', 'manual_batch')
      .where('source_order_number', 'in', [carryoverMarker, offsetMarker])
      .where('status', 'in', ['draft', 'approved'])
      .execute(),
  ]);
  const preLockedEmployeeIds = new Set<string>(
    [...periodEmpRows, ...carryoverEmpRows].map((r) => r.employee_id).sort(),
  );
  for (const empId of preLockedEmployeeIds) {
    await lockEmployeeErasure(ctx.trx, ctx.orgId, empId);
  }
  return { carryoverMonth, preLockedEmployeeIds };
}

export async function reconcileCommissionCarryoversCore(
  ctx: CommandContext,
  params: {
    callerUserId: string;
    legalEntityId: string;
    periodMonth: string;
    carryoverMonth: string;
    preLockedEmployeeIds: ReadonlySet<string>;
    art102FlooredEmployees: HrCommissionSyncPayrollResult['art102FlooredEmployees'];
  },
): Promise<void> {
  const { callerUserId, legalEntityId, periodMonth, carryoverMonth, preLockedEmployeeIds } = params;
  const carryoverMarker = `CARRYOVER-${periodMonth}`;
  const offsetMarker = `CARRYOVER-OFFSET-${periodMonth}`;

  const targetCarryoverByEmployee = new Map<string, ReturnType<typeof money>>();
  for (const floored of params.art102FlooredEmployees) {
    const amt = money(floored.carryoverClawbackVnd);
    if (amt.greaterThan(ZERO)) {
      targetCarryoverByEmployee.set(floored.employeeId, amt);
    }
  }

  const existingEntityCarryovers = await ctx.trx
    .selectFrom('ludy_hr.commission_statement_line')
    .select(['employee_id'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('period_month', '>', periodMonth)
    .where('source_kind', '=', 'manual_batch')
    .where('source_order_number', 'in', [carryoverMarker, offsetMarker])
    .where('status', 'in', ['draft', 'approved'])
    .execute();

  const carryoverEmployeeIds = [
    ...new Set([
      ...targetCarryoverByEmployee.keys(),
      ...existingEntityCarryovers.map((r) => r.employee_id),
    ]),
  ].sort();

  for (const employeeId of carryoverEmployeeIds) {
    const targetCarryover = targetCarryoverByEmployee.get(employeeId) ?? ZERO;
    if (!preLockedEmployeeIds.has(employeeId)) {
      await lockEmployeeErasure(ctx.trx, ctx.orgId, employeeId);
    }
    const emp = await loadActiveEmployeeStatus(ctx.trx, ctx.orgId, employeeId);
    if (!emp || emp.erased_at !== null || emp.legal_entity_id !== legalEntityId) {
      continue;
    }

    await lockCommissionEmployeePeriod(ctx.trx, ctx.orgId, emp.id, carryoverMonth);

    const existingRows = await ctx.trx
      .selectFrom('ludy_hr.commission_statement_line')
      .select(['id', 'period_month', 'line_kind', 'source_order_number', 'status', 'commission_amount_vnd'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('employee_id', '=', emp.id)
      .where('period_month', '>', periodMonth)
      .where('source_kind', '=', 'manual_batch')
      .where('source_order_number', 'in', [carryoverMarker, offsetMarker])
      .where('status', 'in', ['draft', 'approved'])
      .orderBy('created_at', 'asc')
      .execute();

    let approvedCarried = ZERO;
    let approvedOffset = ZERO;
    const draftClawbacks: Array<(typeof existingRows)[number]> = [];
    const draftOffsets: Array<(typeof existingRows)[number]> = [];
    for (const row of existingRows) {
      if (row.source_order_number === carryoverMarker && row.line_kind === 'clawback') {
        if (row.status === 'approved') {
          approvedCarried = approvedCarried.plus(money(row.commission_amount_vnd).abs());
        } else {
          draftClawbacks.push(row);
        }
      } else if (row.source_order_number === offsetMarker && row.line_kind === 'adjustment') {
        if (row.status === 'approved') {
          approvedOffset = approvedOffset.plus(money(row.commission_amount_vnd));
        } else {
          draftOffsets.push(row);
        }
      }
    }

    const cancelDrafts = async (rowsToCancel: readonly (typeof existingRows)[number][]) => {
      for (const staleDraft of rowsToCancel) {
        await ctx.trx
          .updateTable('ludy_hr.commission_statement_line')
          .set({ status: 'cancelled', cancelled_by: callerUserId, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', staleDraft.id)
          .execute();
      }
    };

    const netApprovedCarried = approvedCarried.minus(approvedOffset);
    const delta = targetCarryover.minus(netApprovedCarried);

    if (delta.isZero()) {
      await cancelDrafts(draftClawbacks);
      await cancelDrafts(draftOffsets);
      continue;
    }

    if (delta.lessThan(ZERO)) {
      await cancelDrafts(draftClawbacks);
      if (emp.status !== 'active') continue;
      const offsetVnd = delta.abs().toFixed(0);
      const matchingDraft = draftOffsets.find((r) => r.period_month === carryoverMonth);
      if (matchingDraft) {
        if (!money(matchingDraft.commission_amount_vnd).equals(money(offsetVnd))) {
          await ctx.trx
            .updateTable('ludy_hr.commission_statement_line')
            .set({ commission_amount_vnd: offsetVnd, updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', matchingDraft.id)
            .execute();
        }
        await cancelDrafts(draftOffsets.filter((r) => r.id !== matchingDraft.id));
        continue;
      }
      await cancelDrafts(draftOffsets);
      const orderedCreatedAt = await loadOrderedCommissionCreatedAt(
        ctx.trx,
        ctx.orgId,
        legalEntityId,
        emp.id,
        carryoverMonth,
      );
      const insertedOffset = await ctx.trx
        .insertInto('ludy_hr.commission_statement_line')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: legalEntityId,
          period_month: carryoverMonth,
          employee_id: emp.id,
          plan_id: null,
          department_id: emp.department_id,
          line_kind: 'adjustment',
          source_kind: 'manual_batch',
          source_order_id: null,
          source_order_number: offsetMarker,
          source_deal_id: null,
          order_date: null,
          settlement_state: 'manual',
          split_pct: '100.000',
          eligible_revenue_vnd: '0',
          quota_target_vnd: null,
          quota_attainment_pct: null,
          effective_rate_pct: '0.000',
          commission_amount_vnd: offsetVnd,
          clawback_of_line_id: null,
          status: 'draft',
          note: `Art. 102 carryover offset adjustment for ${periodMonth}`,
          created_by: callerUserId,
          created_at: orderedCreatedAt,
          updated_at: ctx.now,
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();
      await emitCommissionApprovalWaiting(ctx, {
        lineId: insertedOffset.id,
        legalEntityId,
        departmentId: emp.department_id,
      });
      continue;
    }

    await cancelDrafts(draftOffsets);
    if (emp.status !== 'active') continue;

    const signedCarryoverVnd = delta.negated().toFixed(0);
    const primaryDraft = draftClawbacks.find((r) => r.period_month === carryoverMonth);
    if (primaryDraft) {
      if (!money(primaryDraft.commission_amount_vnd).equals(money(signedCarryoverVnd))) {
        await ctx.trx
          .updateTable('ludy_hr.commission_statement_line')
          .set({ commission_amount_vnd: signedCarryoverVnd, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', primaryDraft.id)
          .execute();
      }
      await cancelDrafts(draftClawbacks.filter((r) => r.id !== primaryDraft.id));
      continue;
    }
    await cancelDrafts(draftClawbacks);

    const orderedCreatedAt = await loadOrderedCommissionCreatedAt(
      ctx.trx,
      ctx.orgId,
      legalEntityId,
      emp.id,
      carryoverMonth,
    );
    const insertedCarryover = await ctx.trx
      .insertInto('ludy_hr.commission_statement_line')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: legalEntityId,
        period_month: carryoverMonth,
        employee_id: emp.id,
        plan_id: null,
        department_id: emp.department_id,
        line_kind: 'clawback',
        source_kind: 'manual_batch',
        source_order_id: null,
        source_order_number: carryoverMarker,
        source_deal_id: null,
        order_date: null,
        settlement_state: 'manual',
        split_pct: '100.000',
        eligible_revenue_vnd: '0',
        quota_target_vnd: null,
        quota_attainment_pct: null,
        effective_rate_pct: '0.000',
        commission_amount_vnd: signedCarryoverVnd,
        clawback_of_line_id: null,
        status: 'draft',
        note: `Art. 102 carryover clawback from ${periodMonth}`,
        created_by: callerUserId,
        created_at: orderedCreatedAt,
        updated_at: ctx.now,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();

    await emitCommissionApprovalWaiting(ctx, {
      lineId: insertedCarryover.id,
      legalEntityId,
      departmentId: emp.department_id,
    });
  }
}

export const commissionSyncPayroll = defineCommand({
  name: 'hr.commission.sync_payroll',
  input: zHrCommissionSyncPayroll,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'commission_statement_line', [
      'id',
      'legal_entity_id',
      'period_month',
      'employee_id',
      'plan_id',
      'department_id',
      'line_kind',
      'source_kind',
      'source_order_id',
      'source_order_number',
      'source_deal_id',
      'order_date',
      'settlement_state',
      'split_pct',
      'eligible_revenue_vnd',
      'quota_target_vnd',
      'quota_attainment_pct',
      'effective_rate_pct',
      'commission_amount_vnd',
      'clawback_of_line_id',
      'status',
      'cancelled_by',
      'note',
      'created_by',
      'created_at',
      'payroll_run_id',
      'synced_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'kpi_commission_entry', [
      'payroll_run_id',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_line', [...LINE_UPDATE_COLUMNS]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_run', ['updated_at']),
  ],
  handler: async (ctx, input): Promise<HrCommissionSyncPayrollResult> => {
    const callerUserId = userOf(ctx.actor);
    const legalEntityId = await resolveEntity(ctx, input.legalEntityId);
    await assertLegalEntityAllowed(ctx, legalEntityId);
    await lockOvertimeRun(ctx.trx, ctx.orgId, legalEntityId, input.periodMonth);

    const { carryoverMonth, preLockedEmployeeIds } = await acquireCommissionSyncLocksCore(
      ctx,
      legalEntityId,
      input.periodMonth,
    );

    const result = await syncDraftPayrollCommissionsForRun(ctx, {
      legalEntityId,
      periodMonth: input.periodMonth,
      runId: input.runId,
    });

    await reconcileCommissionCarryoversCore(ctx, {
      callerUserId,
      legalEntityId,
      periodMonth: input.periodMonth,
      carryoverMonth,
      preLockedEmployeeIds,
      art102FlooredEmployees: result.art102FlooredEmployees,
    });

    ctx.audit({
      runId: result.runId,
      legalEntityId: result.legalEntityId,
      periodMonth: result.periodMonth,
      syncedLineCount: result.syncedLineCount,
      alreadySyncedCount: result.alreadySyncedCount,
      updatedEmployeeCount: result.updatedEmployeeCount,
      skippedEmployeeCount: result.skippedEmployeeCount,
      art102FlooredCount: result.art102FlooredEmployees.length,
    });

    return result;
  },
});

export interface HrCommissionBriefSourceData {
  legalEntityId: string;
  periodMonth: string;
  scope: 'org' | 'department';
  lang: 'vi' | 'en';
  source: {
    periodMonth: string;
    scope: 'org' | 'department';
    summary: {
      lineCount: number;
      draftCount: number;
      approvedCount: number;
      syncedCount: number;
      unsyncedApprovedCount: number;
      grossCommissionVnd: string;
      totalClawbackVnd: string;
      payableCommissionVnd: string;
      carryoverClawbackVnd: string;
      art102FlooredCount: number;
      unpaidRiskCount: number;
      clawbackOrDuplicateCount: number;
      poolSpikeFlagged: boolean;
    };
    unpaidRiskLines: Array<{
      employeeAlias: string;
      orderAlias: string;
      settlementState: HrCommissionSettlementStateValue;
      commissionAmountVnd: string;
      status: HrCommissionLineStatusValue;
    }>;
    clawbackOrDuplicateItems: Array<{
      kind: 'cancelled_order_without_clawback' | 'pending_clawback' | 'duplicate_split_over_100';
      employeeAlias: string | null;
      orderAlias: string | null;
      amountVnd: string;
      totalSplitPct?: string;
    }>;
    poolMarginSpike: {
      currentPoolVnd: string;
      currentRevenueVnd: string;
      currentPoolRatePct: string;
      baselineMonthCount: number;
      baselineAvgPoolVnd: string;
      baselineAvgPoolRatePct: string;
      poolDeltaPct: string | null;
      rateDeltaPp: string | null;
      flagged: boolean;
    };
  };
  forbiddenTerms: string[];
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

export const commissionBriefRead = defineQuery({
  name: 'hr.commission.brief.read',
  input: zHrCommissionBriefAsk,
  access: STAFF_ROLES,
  handler: async (ctx, input): Promise<HrCommissionBriefSourceData> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
    const isOwnerOrAdmin = role === 'owner' || role === 'admin';

    const managedDeptIds = isOwnerOrAdmin
      ? new Set<string>()
      : new Set((await loadManagedDepartmentSet(ctx.trx, ctx.orgId, callerUserId)).map((d) => d.id));
    if (!isOwnerOrAdmin && managedDeptIds.size === 0) {
      throw statementQueueForbidden();
    }
    if (!isOwnerOrAdmin && input.departmentId !== undefined && !managedDeptIds.has(input.departmentId)) {
      throw departmentForbidden();
    }

    let legalEntityId: string;
    if (isOwnerOrAdmin) {
      legalEntityId = await resolveEntity(ctx, input.legalEntityId);
      await assertLegalEntityAllowed(ctx, legalEntityId);
    } else {
      const deptRows = await ctx.trx
        .selectFrom('ludy_hr.department')
        .select(['id', 'legal_entity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', [...managedDeptIds])
        .where('archived_at', 'is', null)
        .execute();
      const targetDept = input.departmentId
        ? deptRows.find((d) => d.id === input.departmentId)
        : deptRows.find(
            (d) => input.legalEntityId === undefined || d.legal_entity_id === input.legalEntityId,
          );
      if (!targetDept) throw departmentForbidden();
      legalEntityId = targetDept.legal_entity_id;
      await assertLegalEntityAllowed(ctx, legalEntityId);
    }

    const periodMonth = input.periodMonth ?? vietnamToday(new Date()).slice(0, 7);
    const priorMonths = [
      previousMonth(periodMonth),
      previousMonth(previousMonth(periodMonth)),
      previousMonth(previousMonth(previousMonth(periodMonth))),
    ];
    const scope: 'org' | 'department' = isOwnerOrAdmin && !input.departmentId ? 'org' : 'department';

    let currentQuery = ctx.trx
      .selectFrom('ludy_hr.commission_statement_line')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('period_month', '=', periodMonth)
      .where('status', 'in', ['draft', 'approved'])
      .where(legalEntityScopeSql());
    if (!isOwnerOrAdmin) {
      currentQuery = currentQuery.where('department_id', 'in', [...managedDeptIds]);
    }
    if (input.departmentId) {
      currentQuery = currentQuery.where('department_id', '=', input.departmentId);
    }

    let baselineQuery = ctx.trx
      .selectFrom('ludy_hr.commission_statement_line')
      .select([
        'period_month',
        sql<string>`COALESCE(SUM(CASE WHEN commission_amount_vnd > 0 THEN commission_amount_vnd ELSE 0 END), 0)::text`.as(
          'pool_vnd',
        ),
        sql<string>`COALESCE(SUM(eligible_revenue_vnd), 0)::text`.as('revenue_vnd'),
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('period_month', 'in', priorMonths)
      .where('line_kind', '=', 'commission')
      .where('status', '=', 'approved')
      .where(legalEntityScopeSql())
      .groupBy('period_month');
    if (!isOwnerOrAdmin) {
      baselineQuery = baselineQuery.where('department_id', 'in', [...managedDeptIds]);
    }
    if (input.departmentId) {
      baselineQuery = baselineQuery.where('department_id', '=', input.departmentId);
    }

    const [rows, baselineRows, gates] = await Promise.all([
      currentQuery.orderBy('created_at', 'asc').orderBy('id', 'asc').limit(2001).execute(),
      baselineQuery.execute(),
      readHrCommissionAiGates(ctx),
    ]);

    if (rows.length > 2000) {
      throw new DomainError(
        'VALIDATION',
        422,
        'Số lượng dòng hoa hồng trong kỳ vượt giới hạn tổng hợp 2.000 dòng; vui lòng thu hẹp bộ lọc theo phòng ban',
      );
    }

    const empIds = [...new Set(rows.map((r) => r.employee_id))];
    const deptIds = [
      ...new Set(rows.map((r) => r.department_id).filter((id): id is string => id !== null)),
    ];
    const [empNames, deptNames] = await Promise.all([
      loadEmployeeDisplayNamesForCaller(ctx.trx, ctx.orgId, [legalEntityId], empIds, isOwnerOrAdmin),
      loadDepartmentNameMap(ctx.trx, ctx.orgId, deptIds),
    ]);

    const empAliasById = new Map<string, string>();
    const orderAliasByKey = new Map<string, string>();
    const forbiddenSet = new Set<string>();

    // Proactively collect all employee names, department names, and order numbers in scope
    // while excluding static JSON schema keywords so common names never trigger false leaks.
    for (const empId of empIds) {
      const realName = empNames.get(empId);
      if (realName && isSafeForbiddenTerm(realName)) {
        forbiddenSet.add(realName.trim());
      }
    }
    for (const deptId of deptIds) {
      const d = deptNames.get(deptId)?.name;
      if (d && isSafeForbiddenTerm(d)) {
        forbiddenSet.add(d.trim());
      }
    }
    for (const r of rows) {
      if (r.source_order_number && r.source_order_number.trim().length >= 3 && isSafeForbiddenTerm(r.source_order_number)) {
        forbiddenSet.add(r.source_order_number.trim());
      }
    }

    const getEmpAlias = (employeeId: string): string => {
      const existing = empAliasById.get(employeeId);
      if (existing) return existing;
      const alias = `E${empAliasById.size + 1}`;
      empAliasById.set(employeeId, alias);
      return alias;
    };

    const getOrderAlias = (orderId: string | null, orderNumber: string | null): string => {
      const key = orderId ?? orderNumber ?? `row-${orderAliasByKey.size + 1}`;
      const existing = orderAliasByKey.get(key);
      if (existing) return existing;
      const alias = `O${orderAliasByKey.size + 1}`;
      orderAliasByKey.set(key, alias);
      return alias;
    };

    // Per-employee Art. 102 net aggregation for summary metrics
    const approvedLinesByEmp = new Map<string, Array<{ commissionAmountVnd: string }>>();
    let draftCount = 0;
    let approvedCount = 0;
    let syncedCount = 0;
    let unsyncedApprovedCount = 0;
    let currentPool = ZERO;
    let currentRevenue = ZERO;

    const unpaidRiskLines: HrCommissionBriefSourceData['source']['unpaidRiskLines'] = [];
    const clawbackOrDuplicateItems: HrCommissionBriefSourceData['source']['clawbackOrDuplicateItems'] =
      [];

    const splitSumByOrder = new Map<string, { totalSplit: ReturnType<typeof money>; totalCommission: ReturnType<typeof money>; orderNumber: string | null }>();
    const activeClawbackSourceIds = new Set(
      rows
        .filter((r) => r.line_kind === 'clawback' && r.clawback_of_line_id !== null)
        .map((r) => r.clawback_of_line_id!),
    );

    const crmCommissionOrderIds = [
      ...new Set(
        rows
          .filter(
            (r) =>
              r.line_kind === 'commission' &&
              r.source_kind === 'crm_sales_order' &&
              r.source_order_id !== null,
          )
          .map((r) => r.source_order_id!),
      ),
    ];

    // Re-check live Finance 131 settlement and CRM order status for owner/admin so the unpaid-order
    // check reflects current AR 131 state (subsequent receipts or reversals) and gracefully falls back
    // to stored settlement_state when Finance/CRM is off, denied, or caller is an L1 dept manager.
    const liveFinanceLookup =
      isOwnerOrAdmin && crmCommissionOrderIds.length > 0
        ? await loadFinanceSettlementsForOrders(ctx, crmCommissionOrderIds)
        : null;
    const crmFactsByOrderId = new Map<string, SalesOrderCommissionFact>();
    if (isOwnerOrAdmin && crmCommissionOrderIds.length > 0) {
      for (const chunk of chunkArray(crmCommissionOrderIds, CRM_SALES_ORDER_COMMISSION_FACTS_MAX)) {
        const crmCheck = await safeCrossAppQuery<SalesOrderCommissionFactsResult>(
          ctx,
          'crm.sales_order.commission_facts',
          { orderIds: chunk, includeCancelled: true, limit: CRM_SALES_ORDER_COMMISSION_FACTS_MAX },
        );
        if (!crmCheck.ok) {
          break;
        }
        for (const item of crmCheck.value.items) {
          crmFactsByOrderId.set(item.orderId.toLowerCase(), item);
        }
      }
    }

    for (const r of rows) {
      if (r.status === 'draft') draftCount += 1;
      if (r.status === 'approved') {
        approvedCount += 1;
        if (r.payroll_run_id !== null) syncedCount += 1;
        else unsyncedApprovedCount += 1;
        const list = approvedLinesByEmp.get(r.employee_id) ?? [];
        list.push({ commissionAmountVnd: r.commission_amount_vnd });
        approvedLinesByEmp.set(r.employee_id, list);
      }

      if (r.line_kind === 'commission') {
        const amt = money(r.commission_amount_vnd);
        if (amt.greaterThan(ZERO)) currentPool = currentPool.plus(amt);
        currentRevenue = currentRevenue.plus(money(r.eligible_revenue_vnd));

        if (r.source_kind === 'crm_sales_order') {
          let effectiveSettlementState: HrCommissionSettlementStateValue = r.settlement_state;
          if (r.source_order_id !== null && liveFinanceLookup?.available) {
            const orderKey = r.source_order_id.toLowerCase();
            const liveSettlement = liveFinanceLookup.byOrderId.get(orderKey);
            const crmFact = crmFactsByOrderId.get(orderKey);
            if (!liveSettlement) {
              effectiveSettlementState = 'not_invoiced';
            } else if (
              liveSettlement.state === 'paid' &&
              crmFact !== undefined &&
              !isOrderFullyCollected131(crmFact, liveSettlement)
            ) {
              effectiveSettlementState = 'partly_paid';
            } else {
              effectiveSettlementState = liveSettlement.state;
            }
          }
          if (UNPAID_SETTLEMENT_STATES.has(effectiveSettlementState)) {
            unpaidRiskLines.push({
              employeeAlias: getEmpAlias(r.employee_id),
              orderAlias: getOrderAlias(r.source_order_id, r.source_order_number),
              settlementState: effectiveSettlementState,
              commissionAmountVnd: normalizeStage6bMoney(r.commission_amount_vnd),
              status: r.status,
            });
          }
        }

        if (r.source_order_id !== null) {
          const orderKey = r.source_order_id.toLowerCase();
          const cur = splitSumByOrder.get(orderKey) ?? {
            totalSplit: ZERO,
            totalCommission: ZERO,
            orderNumber: r.source_order_number,
          };
          cur.totalSplit = cur.totalSplit.plus(money(r.split_pct));
          cur.totalCommission = cur.totalCommission.plus(money(r.commission_amount_vnd));
          splitSumByOrder.set(orderKey, cur);
        }
      } else if (r.line_kind === 'clawback' && r.status === 'draft') {
        clawbackOrDuplicateItems.push({
          kind: 'pending_clawback',
          employeeAlias: getEmpAlias(r.employee_id),
          orderAlias:
            r.source_order_id || r.source_order_number
              ? getOrderAlias(r.source_order_id, r.source_order_number)
              : null,
          amountVnd: normalizeStage6bMoney(money(r.commission_amount_vnd).abs().toFixed()),
        });
      }
    }

    // Check duplicate split > 100% on any order
    for (const [orderId, agg] of splitSumByOrder.entries()) {
      if (agg.totalSplit.greaterThan(HUNDRED)) {
        clawbackOrDuplicateItems.push({
          kind: 'duplicate_split_over_100',
          employeeAlias: null,
          orderAlias: getOrderAlias(orderId, agg.orderNumber),
          amountVnd: normalizeStage6bMoney(agg.totalCommission.toFixed()),
          totalSplitPct: agg.totalSplit.toDecimalPlaces(2).toFixed(2),
        });
      }
    }

    // Always load cross-month active clawback references for approved commission rows in scope
    // so neither L1 managers nor CRM-off orgs get false positives when a clawback lives in a later month.
    const approvedCommissionIds = rows
      .filter((r) => r.line_kind === 'commission' && r.status === 'approved')
      .map((r) => r.id);
    if (approvedCommissionIds.length > 0) {
      const existingCbs = await ctx.trx
        .selectFrom('ludy_hr.commission_statement_line')
        .select(['clawback_of_line_id'])
        .where('org_id', '=', ctx.orgId)
        .where('clawback_of_line_id', 'in', approvedCommissionIds)
        .where('status', 'in', ['draft', 'approved'])
        .execute();
      for (const cb of existingCbs) {
        if (cb.clawback_of_line_id) activeClawbackSourceIds.add(cb.clawback_of_line_id);
      }
    }

    // Check cancelled CRM orders with approved commission and no active clawback (owner/admin only when CRM on)
    if (isOwnerOrAdmin && crmFactsByOrderId.size > 0) {
      for (const r of rows) {
        if (
          r.line_kind === 'commission' &&
          r.status === 'approved' &&
          r.source_order_id !== null &&
          crmFactsByOrderId.get(r.source_order_id.toLowerCase())?.status === 'cancelled' &&
          !activeClawbackSourceIds.has(r.id)
        ) {
          clawbackOrDuplicateItems.push({
            kind: 'cancelled_order_without_clawback',
            employeeAlias: getEmpAlias(r.employee_id),
            orderAlias: getOrderAlias(r.source_order_id, r.source_order_number),
            amountVnd: normalizeStage6bMoney(r.commission_amount_vnd),
          });
        }
      }
    }

    // Also flag any approved line whose stored settlement_state is already 'cancelled' without an active clawback
    const flaggedCancelledKeys = new Set(
      clawbackOrDuplicateItems
        .filter((i) => i.kind === 'cancelled_order_without_clawback')
        .map((i) => `${i.employeeAlias}:${i.orderAlias}`),
    );
    for (const r of rows) {
      if (
        r.line_kind === 'commission' &&
        r.status === 'approved' &&
        r.settlement_state === 'cancelled' &&
        !activeClawbackSourceIds.has(r.id)
      ) {
        const empAlias = getEmpAlias(r.employee_id);
        const orderAlias = getOrderAlias(r.source_order_id, r.source_order_number);
        const key = `${empAlias}:${orderAlias}`;
        if (!flaggedCancelledKeys.has(key)) {
          flaggedCancelledKeys.add(key);
          clawbackOrDuplicateItems.push({
            kind: 'cancelled_order_without_clawback',
            employeeAlias: empAlias,
            orderAlias,
            amountVnd: normalizeStage6bMoney(r.commission_amount_vnd),
          });
        }
      }
    }

    let grossCommission = ZERO;
    let totalClawback = ZERO;
    let payableCommission = ZERO;
    let carryoverClawback = ZERO;
    let art102FlooredCount = 0;

    for (const empLines of approvedLinesByEmp.values()) {
      const net = calculateNetPayrollCommission(empLines);
      grossCommission = grossCommission.plus(money(net.grossCommissionVnd));
      totalClawback = totalClawback.plus(money(net.totalClawbackVnd));
      payableCommission = payableCommission.plus(money(net.payableCommissionVnd));
      carryoverClawback = carryoverClawback.plus(money(net.carryoverClawbackVnd));
      if (net.art102FloorApplied) art102FlooredCount += 1;
    }

    // 3-month baseline pool margin spike check (strict decimal.js)
    const currentPoolRate = currentRevenue.greaterThan(ZERO)
      ? currentPool.mul(HUNDRED).div(currentRevenue).toDecimalPlaces(2)
      : ZERO;
    const baselineMonthCount = baselineRows.length;
    let baselinePoolSum = ZERO;
    let baselineRevSum = ZERO;
    for (const b of baselineRows) {
      baselinePoolSum = baselinePoolSum.plus(money(b.pool_vnd));
      baselineRevSum = baselineRevSum.plus(money(b.revenue_vnd));
    }
    const baselineAvgPool =
      baselineMonthCount > 0
        ? baselinePoolSum.div(baselineMonthCount).toDecimalPlaces(0)
        : ZERO;
    const baselineAvgRate = baselineRevSum.greaterThan(ZERO)
      ? baselinePoolSum.mul(HUNDRED).div(baselineRevSum).toDecimalPlaces(2)
      : ZERO;

    const poolDeltaPctDec =
      baselineMonthCount > 0 && baselineAvgPool.greaterThan(ZERO)
        ? currentPool.minus(baselineAvgPool).mul(HUNDRED).div(baselineAvgPool).toDecimalPlaces(1)
        : null;
    const rateDeltaPpDec =
      baselineMonthCount > 0 && currentRevenue.greaterThan(ZERO) && baselineRevSum.greaterThan(ZERO)
        ? currentPoolRate.minus(baselineAvgRate).toDecimalPlaces(2)
        : null;
    const poolSpikeFlagged =
      baselineMonthCount > 0 &&
      currentPool.greaterThan(ZERO) &&
      ((poolDeltaPctDec !== null && poolDeltaPctDec.gte(POOL_SPIKE_PCT_THRESHOLD)) ||
        (rateDeltaPpDec !== null && rateDeltaPpDec.gte(POOL_RATE_DELTA_PP_THRESHOLD)));

    const fmtInt = (d: ReturnType<typeof money>): string => (d.isZero() ? '0' : d.toFixed(0));

    return {
      legalEntityId,
      periodMonth,
      scope,
      lang: input.lang,
      source: {
        periodMonth,
        scope,
        summary: {
          lineCount: rows.length,
          draftCount,
          approvedCount,
          syncedCount,
          unsyncedApprovedCount,
          grossCommissionVnd: fmtInt(grossCommission),
          totalClawbackVnd: fmtInt(totalClawback),
          payableCommissionVnd: fmtInt(payableCommission),
          carryoverClawbackVnd: fmtInt(carryoverClawback),
          art102FlooredCount,
          unpaidRiskCount: unpaidRiskLines.length,
          clawbackOrDuplicateCount: clawbackOrDuplicateItems.length,
          poolSpikeFlagged,
        },
        unpaidRiskLines: unpaidRiskLines.slice(0, 20),
        clawbackOrDuplicateItems: clawbackOrDuplicateItems.slice(0, 20),
        poolMarginSpike: {
          currentPoolVnd: fmtInt(currentPool),
          currentRevenueVnd: fmtInt(currentRevenue),
          currentPoolRatePct: currentPoolRate.toFixed(2),
          baselineMonthCount,
          baselineAvgPoolVnd: fmtInt(baselineAvgPool),
          baselineAvgPoolRatePct: baselineAvgRate.toFixed(2),
          poolDeltaPct: poolDeltaPctDec === null ? null : poolDeltaPctDec.toFixed(1),
          rateDeltaPp: rateDeltaPpDec === null ? null : rateDeltaPpDec.toFixed(2),
          flagged: poolSpikeFlagged,
        },
      },
      forbiddenTerms: [...forbiddenSet].slice(0, 300),
      aiStopped: gates.aiStopped,
      aiBudgetSpent: gates.aiBudgetSpent,
    };
  },
});

export const commissionBriefAiStatus = defineQuery({
  name: 'hr.commission.brief.ai_status',
  input: zHrCommissionBriefAiStatusAsk,
  access: STAFF_ROLES,
  handler: async (ctx): Promise<{ aiStopped: boolean }> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
    const isOwnerOrAdmin = role === 'owner' || role === 'admin';
    if (!isOwnerOrAdmin) {
      const managedDepts = await loadManagedDepartmentSet(ctx.trx, ctx.orgId, callerUserId);
      if (managedDepts.length === 0) {
        throw statementQueueForbidden();
      }
    }
    const gates = await readHrCommissionAiGates(ctx);
    return { aiStopped: gates.aiStopped };
  },
});

export const commissionBriefAudit = defineCommand({
  name: 'hr.commission.brief.audit',
  input: zHrCommissionBriefAuditInput,
  risk: 'R0',
  sideEffect: 'none',
  access: STAFF_ROLES,
  writes: [],
  handler: async (ctx, input): Promise<{ ok: true }> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
    const isOwnerOrAdmin = role === 'owner' || role === 'admin';
    if (!isOwnerOrAdmin) {
      const managedDepts = await loadManagedDepartmentSet(ctx.trx, ctx.orgId, callerUserId);
      if (managedDepts.length === 0) {
        throw statementQueueForbidden();
      }
    }
    await assertLegalEntityAllowed(ctx, input.legalEntityId);
    ctx.audit({
      legalEntityId: input.legalEntityId,
      periodMonth: input.periodMonth,
      scope: input.scope,
      checkCount: input.checkCount,
      flaggedCheckCount: input.flaggedCheckCount,
      aiOutcome: input.aiOutcome,
    });
    return { ok: true };
  },
});

export interface CommissionWatchesSummary {
  pendingApprovalCount: number;
  clawbackReviewCount: number;
}

export async function loadCommissionWatchesForScope(
  ctx: QueryContext,
  opts: {
    isAdmin: boolean;
    managedDepartmentIds: ReadonlySet<string>;
    legalEntityId?: string | undefined;
  },
): Promise<CommissionWatchesSummary> {
  if (!opts.isAdmin && opts.managedDepartmentIds.size === 0) {
    return { pendingApprovalCount: 0, clawbackReviewCount: 0 };
  }

  const leSql = opts.legalEntityId
    ? sql<boolean>`(${legalEntityScopeSql('c.legal_entity_id')} AND c.legal_entity_id = ${opts.legalEntityId}::uuid)`
    : legalEntityScopeSql('c.legal_entity_id');

  if (opts.isAdmin) {
    const row = await ctx.trx
      .selectFrom('ludy_hr.commission_statement_line as c')
      .innerJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'c.org_id').onRef('e.id', '=', 'c.employee_id'),
      )
      .select([
        sql<number>`COUNT(*) FILTER (WHERE c.line_kind IN ('commission', 'adjustment'))::int`.as(
          'pending_approval_count',
        ),
        sql<number>`COUNT(*) FILTER (WHERE c.line_kind = 'clawback')::int`.as(
          'clawback_review_count',
        ),
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.status', '=', 'draft')
      .where('e.erased_at', 'is', null)
      .where('e.status', '=', 'active')
      .where(leSql)
      .executeTakeFirst();
    return {
      pendingApprovalCount: Number(row?.pending_approval_count ?? 0),
      clawbackReviewCount: Number(row?.clawback_review_count ?? 0),
    };
  }

  // L1 department managers must NEVER read payroll_employee directly; filter via shift_visible_employees.
  const rows = await ctx.trx
    .selectFrom('ludy_hr.commission_statement_line as c')
    .select([
      'c.legal_entity_id',
      'c.employee_id',
      sql<number>`COUNT(*) FILTER (WHERE c.line_kind IN ('commission', 'adjustment'))::int`.as(
        'pending_approval_count',
      ),
      sql<number>`COUNT(*) FILTER (WHERE c.line_kind = 'clawback')::int`.as(
        'clawback_review_count',
      ),
    ])
    .where('c.org_id', '=', ctx.orgId)
    .where('c.status', '=', 'draft')
    .where('c.department_id', 'in', [...opts.managedDepartmentIds])
    .where(leSql)
    .groupBy(['c.legal_entity_id', 'c.employee_id'])
    .execute();

  if (rows.length === 0) {
    return { pendingApprovalCount: 0, clawbackReviewCount: 0 };
  }

  const visibleIds = await loadEmployeeDisplayNamesForCaller(
    ctx.trx,
    ctx.orgId,
    rows.map((r) => r.legal_entity_id),
    rows.map((r) => r.employee_id),
    false,
  );

  let pendingApprovalCount = 0;
  let clawbackReviewCount = 0;
  for (const r of rows) {
    if (!visibleIds.has(r.employee_id)) continue;
    pendingApprovalCount += Number(r.pending_approval_count ?? 0);
    clawbackReviewCount += Number(r.clawback_review_count ?? 0);
  }
  return { pendingApprovalCount, clawbackReviewCount };
}

export const hrSalesCommissionCommands = [
  commissionPlanUpsert,
  commissionPlanArchive,
  commissionStatementCreateManual,
  commissionStatementGenerate,
  commissionStatementApprove,
  commissionStatementReject,
  commissionStatementCancel,
  commissionClawbackCreate,
  commissionSyncPayroll,
  commissionBriefAudit,
];

export const hrSalesCommissionQueries = [
  commissionPlanList,
  commissionStatementList,
  commissionStatementPreview,
  commissionClawbackScan,
  commissionBriefRead,
  commissionBriefAiStatus,
  selfCommissionStatementList,
];
