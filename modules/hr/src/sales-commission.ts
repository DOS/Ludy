// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 39C S39C-1 (#10855, docs/plan/payroll.md section 40):
// Sales commission plans (flat %, progressive marginal tiers, quota attainment),
// zero-setup VN SME presets, manual statement CRUD/approval with L1 department-manager
// scoping, anti-self-approval (sole-owner OPC exception), and rep self-service queries.
import { sql } from 'kysely';
import {
  HR_ERASED_NAME,
  tableWrite,
  zHrCommissionPlanList,
  zHrCommissionPlanRef,
  zHrCommissionPlanUpsert,
  zHrCommissionStatementApprove,
  zHrCommissionStatementCreateManual,
  zHrCommissionStatementList,
  zHrCommissionStatementRef,
  zHrCommissionStatementReject,
  zHrSelfCommissionStatementList,
  type HrCommissionLineKindValue,
  type HrCommissionLineStatusValue,
  type HrCommissionPlanActionResult,
  type HrCommissionPlanListResult,
  type HrCommissionPlanView,
  type HrCommissionPresetKindValue,
  type HrCommissionPresetView,
  type HrCommissionRecognitionBasisValue,
  type HrCommissionRevenueBasisValue,
  type HrCommissionSettlementStateValue,
  type HrCommissionSourceKindValue,
  type HrCommissionStatementActionResult,
  type HrCommissionStatementLineView,
  type HrCommissionStatementListResult,
  type HrCommissionStatementSummary,
  type HrCommissionTier,
  type HrSelfCommissionStatementListResult,
} from '@ludy/kernel-contract';
import {
  VN_SME_COMMISSION_PRESETS,
  calculateCommissionClawback,
  calculateNetPayrollCommission,
  calculateSalesCommission,
  money,
  validateCommissionPlanRule,
  type CommissionTier,
} from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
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
import { isoDate as iso } from './payroll-dates.ts';
import {
  assertStage6bNotSelfApprover,
  isoTimestamp,
  loadActiveEmployeeStatus,
  loadDepartmentNameMap,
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

    let existingById: RawCommissionPlanRow | undefined;
    if (input.planId) {
      existingById = await ctx.trx
        .selectFrom('ludy_hr.commission_plan')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.planId)
        .forUpdate()
        .executeTakeFirst();
      if (!existingById) throw planNotFound();
      if (input.legalEntityId && input.legalEntityId !== existingById.legal_entity_id) {
        throw planNotFound();
      }
      await assertLegalEntityAllowed(ctx, existingById.legal_entity_id);
    }

    const legalEntityId = existingById
      ? existingById.legal_entity_id
      : await resolveEntity(ctx, input.legalEntityId);
    if (!existingById) {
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

    if (employeeId !== null) {
      await lockEmployeeErasure(ctx.trx, ctx.orgId, employeeId);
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
    } else {
      const managedDepts = await loadManagedDepartmentSet(ctx.trx, ctx.orgId, callerUserId);
      const managedSet = new Set(managedDepts.map((d) => d.id));
      if (!peek.department_id || !managedSet.has(peek.department_id)) {
        throw departmentForbidden();
      }
    }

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
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'commission_statement_line', ['status', 'updated_at'])],
  handler: async (ctx, input): Promise<HrCommissionStatementActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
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
    await assertLegalEntityAllowed(ctx, existing.legal_entity_id);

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
        .set({ status: 'cancelled', updated_at: ctx.now })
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
    };
  },
});

export const hrSalesCommissionCommands = [
  commissionPlanUpsert,
  commissionPlanArchive,
  commissionStatementCreateManual,
  commissionStatementApprove,
  commissionStatementReject,
  commissionStatementCancel,
];

export const hrSalesCommissionQueries = [
  commissionPlanList,
  commissionStatementList,
  selfCommissionStatementList,
];
