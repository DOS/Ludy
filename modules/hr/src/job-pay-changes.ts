// SPDX-License-Identifier: AGPL-3.0-only
// Stage 43 (S43-1, #12518, docs/plan/payroll.md section 45):
// Effective-dated Job & Pay Change engine, VN + Global payroll impact preview,
// transitive manager cycle guard, atomic addendum draft link, and eSign anti-double-sync.
// S43-2 (#12519): the pseudonymized source of Ly's risk checks and brief, and its audit command.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  HR_DEFAULT_WORKING_DAYS,
  HR_ERASED_NAME,
  isGlobalPack,
  tableWrite,
  vietnamToday,
  zHrJobPayChangeApplyDueInput,
  zHrJobPayChangeApproveInput,
  zHrJobPayChangeBriefAsk,
  zHrJobPayChangeBriefAuditInput,
  zHrJobPayChangeCancelInput,
  zHrJobPayChangeCreateInput,
  zHrJobPayChangeListInput,
  zHrJobPayChangePreviewInput,
  zHrJobPayChangeRejectInput,
  zHrPerformanceCompAllowanceChangeList,
  type HrJobPayChangeApplyDueItem,
  type HrJobPayChangeApplyDueResult,
  type HrJobPayChangeKind,
  type HrJobPayChangeListResult,
  type HrJobPayChangePayBasis,
  type HrJobPayChangePreviewResult,
  type HrJobPayChangeRiskFinding,
  type HrJobPayChangeSnapshotFigure,
  type HrJobPayChangeStatus,
  type HrJobPayChangeView,
  type HrPerformanceCompAllowanceChange,
  type HrProbationRoleTier,
  type LocalizationPack,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  hasFreshMfa,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import {
  PAYROLL_RULES,
  analyzeContractRenewalHistory,
  calculateGlobalPayroll,
  calculatePayroll,
  calculatePerWorkedDayAllowance,
  formatPayrollAmount,
  money,
  payrollCurrencyMinorUnits,
  roundPayrollAmount,
  ruleInForce,
  toMoney,
  type PayrollAllowance,
  type PayrollCalculation,
} from '@ludy/l10n-vn';
import {
  EMPLOYMENT_COLUMNS,
  MANAGERS,
  assertLegalEntityAllowed,
  legalEntityScopeSql,
  loadEmployee,
  lockEmployeeErasure,
  prepareEmploymentTerms,
  requireActive,
  resolveDepartment,
  resolveWorkLocation,
  userOf,
} from './employees.ts';
import { loadActiveGlobalDeductionRules } from './global-deduction-rules.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso } from './payroll-dates.ts';
import { readHrSelfAiMeta } from './self-coworker.ts';
import { LINE_UPDATE_COLUMNS } from './payroll-run.ts';
import {
  assertDraftOrNoPayrollRun,
  assertStage6bNotSelfApprover,
  isoTimestamp,
  requireStage6bRole,
} from './stage6b-shared.ts';
import {
  dateRangesOverlap,
  lockOpenDraftRunsForEntities,
  resolveValidatedAllowanceSplit,
  syncOpenDraftRunsForEmployeeAllowances,
} from './stage8c-compensation.ts';

type Trx = QueryContext['trx'];

const CHANGE_LIST_DEFAULT_LIMIT = 100;
const CHANGE_APPLY_DUE_LIMIT = 100;
const MANAGER_GRAPH_MAX_DEPTH = 200;

const changeNotFound = () =>
  new DomainError('HR_LIFECYCLE_CHANGE_NOT_FOUND', 404, 'Không tìm thấy yêu cầu thay đổi công việc hoặc lương này');

function nextYearMonth(ym: string): string {
  const year = Number(ym.slice(0, 4));
  const month = Number(ym.slice(5, 7));
  if (month === 12) return `${String(year + 1).padStart(4, '0')}-01`;
  return `${String(year).padStart(4, '0')}-${String(month + 1).padStart(2, '0')}`;
}

function calendarDaysInMonth(ym: string): number {
  const year = Number(ym.slice(0, 4));
  const month = Number(ym.slice(5, 7));
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Resolves the payroll run month where a change effective on `effectiveOn` first takes effect
 * under Ludy's untouched `termsInForceForMonth` (which compares `effective_from <= monthStart`).
 * Day 01 activates in the same month; day > 01 activates in the next calendar month.
 */
export function resolvePayrollEffectiveMonth(effectiveOn: string): {
  payrollEffectiveMonth: string;
  isMidMonth: boolean;
  effectiveDay: number;
  daysInEffectiveMonth: number;
} {
  const ym = effectiveOn.slice(0, 7);
  const effectiveDay = Number(effectiveOn.slice(8, 10));
  const daysInEffectiveMonth = calendarDaysInMonth(ym);
  const isMidMonth = effectiveDay > 1;
  return {
    payrollEffectiveMonth: isMidMonth ? nextYearMonth(ym) : ym,
    isMidMonth,
    effectiveDay,
    daysInEffectiveMonth,
  };
}

export function normalizeDecimalNullable(value: string | null | undefined, minorUnits: number): string | null {
  if (value === null || value === undefined) return null;
  return formatPayrollAmount(money(value), minorUnits);
}

export function assertCurrencyPrecision(value: string | null | undefined, currency: string, fieldLabel: string): void {
  if (value === null || value === undefined) return;
  const minorUnits = payrollCurrencyMinorUnits(currency);
  const dec = money(value);
  if (!dec.equals(roundPayrollAmount(dec, minorUnits))) {
    throw new DomainError(
      'HR_LIFECYCLE_CHANGE_AMOUNT_PRECISION',
      422,
      `${fieldLabel} vượt quá ${minorUnits} chữ số thập phân của tiền tệ ${currency}`,
    );
  }
}

export function assertPositiveBasisRate(
  payBasis: HrJobPayChangePayBasis,
  hourlyRate: string | null,
  pieceRate: string | null,
): void {
  if (payBasis === 'hourly' && (hourlyRate === null || money(hourlyRate).lte(0))) {
    throw new DomainError(
      'HR_LIFECYCLE_CHANGE_RATE_REQUIRED',
      422,
      'Đơn giá theo giờ phải lớn hơn 0 khi chọn hình thức trả lương theo giờ',
    );
  }
  if (payBasis === 'piece_rate' && (pieceRate === null || money(pieceRate).lte(0))) {
    throw new DomainError(
      'HR_LIFECYCLE_CHANGE_RATE_REQUIRED',
      422,
      'Đơn giá theo sản phẩm phải lớn hơn 0 khi chọn hình thức trả lương theo sản phẩm',
    );
  }
}

export function normalizeAddendumPayRate(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return money(value).toDecimalPlaces(2).toFixed(2);
}

export interface RawLifecycleChangeRow {
  id: string;
  org_id: string;
  legal_entity_id: string;
  employee_id: string;
  change_kind: string;
  effective_on: Date | string;
  status: string;
  currency: string;
  previous_job_title: string | null;
  new_job_title: string | null;
  previous_department_id: string | null;
  new_department_id: string | null;
  previous_home_location_id: string | null;
  new_home_location_id: string | null;
  previous_manager_employee_id: string | null;
  new_manager_employee_id: string | null;
  previous_pay_basis: string | null;
  new_pay_basis: string | null;
  previous_base_wage: string | null;
  new_base_wage: string | null;
  previous_hourly_rate: string | null;
  new_hourly_rate: string | null;
  previous_piece_rate: string | null;
  new_piece_rate: string | null;
  reason_code: string | null;
  note: string | null;
  decision_note: string | null;
  contract_addendum_id: string | null;
  review_participant_id: string | null;
  allowance_changes: unknown | null;
  applied_employment_id: string | null;
  approved_by: string | null;
  approved_at: Date | string | null;
  rejected_by: string | null;
  rejected_at: Date | string | null;
  applied_by: string | null;
  applied_at: Date | string | null;
  cancelled_by: string | null;
  cancelled_at: Date | string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export function mapLifecycleChangeView(row: RawLifecycleChangeRow): HrJobPayChangeView {
  const minorUnits = payrollCurrencyMinorUnits(row.currency);
  return {
    id: row.id,
    employeeId: row.employee_id,
    legalEntityId: row.legal_entity_id,
    changeKind: row.change_kind as HrJobPayChangeKind,
    effectiveOn: iso(row.effective_on),
    status: row.status as HrJobPayChangeStatus,
    currency: row.currency,
    previousJobTitle: row.previous_job_title,
    newJobTitle: row.new_job_title,
    previousDepartmentId: row.previous_department_id,
    newDepartmentId: row.new_department_id,
    previousHomeLocationId: row.previous_home_location_id,
    newHomeLocationId: row.new_home_location_id,
    previousManagerEmployeeId: row.previous_manager_employee_id,
    newManagerEmployeeId: row.new_manager_employee_id,
    previousPayBasis: (row.previous_pay_basis as HrJobPayChangePayBasis | null) ?? null,
    newPayBasis: (row.new_pay_basis as HrJobPayChangePayBasis | null) ?? null,
    previousBaseWage: normalizeDecimalNullable(row.previous_base_wage, minorUnits),
    newBaseWage: normalizeDecimalNullable(row.new_base_wage, minorUnits),
    previousHourlyRate: normalizeDecimalNullable(row.previous_hourly_rate, minorUnits),
    newHourlyRate: normalizeDecimalNullable(row.new_hourly_rate, minorUnits),
    previousPieceRate: normalizeDecimalNullable(row.previous_piece_rate, minorUnits),
    newPieceRate: normalizeDecimalNullable(row.new_piece_rate, minorUnits),
    reasonCode: row.reason_code,
    note: row.note,
    decisionNote: row.decision_note,
    contractAddendumId: row.contract_addendum_id,
    reviewParticipantId: row.review_participant_id,
    allowanceChanges: Array.isArray(row.allowance_changes)
      ? (row.allowance_changes as Record<string, unknown>[])
      : null,
    appliedEmploymentId: row.applied_employment_id,
    approvedBy: row.approved_by,
    approvedAt: isoTimestamp(row.approved_at),
    rejectedBy: row.rejected_by,
    rejectedAt: isoTimestamp(row.rejected_at),
    appliedBy: row.applied_by,
    appliedAt: isoTimestamp(row.applied_at),
    cancelledBy: row.cancelled_by,
    cancelledAt: isoTimestamp(row.cancelled_at),
    createdBy: row.created_by,
    createdAt: isoTimestamp(row.created_at) ?? '',
    updatedAt: isoTimestamp(row.updated_at) ?? '',
  };
}

export async function readOrgLocaleAndCurrency(
  trx: Trx,
  orgId: string,
): Promise<{ baseCurrency: string; localizationPack: LocalizationPack }> {
  const tenant = await trx
    .selectFrom('ludy_kernel.tenant')
    .select(['base_currency', 'localization_pack'])
    .where('org_id', '=', orgId)
    .executeTakeFirstOrThrow();
  return {
    baseCurrency: tenant.base_currency,
    localizationPack: tenant.localization_pack,
  };
}

export interface CurrentEmploymentRow {
  id: string;
  legal_entity_id: string;
  effective_from: Date | string;
  contract_type: 'indefinite' | 'fixed_term' | 'none';
  contract_form: 'electronic' | 'oral' | 'written' | null;
  term_months: number | null;
  contract_end_on: Date | string | null;
  fixed_term_sequence: number | null;
  probation_role_tier: HrProbationRoleTier | null;
  probation_end_on: Date | string | null;
  probation_wage: string | null;
  region: 'I' | 'II' | 'III' | 'IV';
  base_wage: string;
  pay_function: 'production' | 'construction' | 'sales' | 'admin' | 'overhead';
  pay_basis: HrJobPayChangePayBasis;
  hourly_rate: string | null;
  piece_rate: string | null;
  scheduled_hours_per_day: string | null;
  tax_resident: boolean;
}

export async function loadBaselineEmployment(
  trx: Trx,
  orgId: string,
  legalEntityId: string,
  employeeId: string,
  effectiveOn: string,
): Promise<{ allRows: CurrentEmploymentRow[]; baseline: CurrentEmploymentRow }> {
  const rows = await trx
    .selectFrom('ludy_hr.payroll_employment')
    .select([
      'id',
      'legal_entity_id',
      'effective_from',
      'contract_type',
      'contract_form',
      'term_months',
      'contract_end_on',
      'fixed_term_sequence',
      'probation_role_tier',
      'probation_end_on',
      'probation_wage',
      'region',
      'base_wage',
      'pay_function',
      'pay_basis',
      'hourly_rate',
      'piece_rate',
      'scheduled_hours_per_day',
      'tax_resident',
    ])
    .where('org_id', '=', orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('employee_id', '=', employeeId)
    .orderBy('effective_from', 'desc')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .execute();

  if (rows.length === 0) {
    throw new DomainError(
      'HR_EMPLOYMENT_NOT_FOUND',
      404,
      'Không tìm thấy hợp đồng lao động hiện tại của nhân viên này',
    );
  }
  const baseline = rows.find((r) => iso(r.effective_from) <= effectiveOn);
  if (!baseline) {
    throw new DomainError(
      'HR_LIFECYCLE_CHANGE_BEFORE_HIRE',
      422,
      'Ngày hiệu lực thay đổi không thể trước ngày bắt đầu hợp đồng đầu tiên của nhân viên',
    );
  }
  return { allRows: rows, baseline };
}

export function moneyEqualNullable(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  return money(a).equals(money(b));
}

export function hasPayDiff(spec: {
  previousPayBasis: HrJobPayChangePayBasis;
  newPayBasis: HrJobPayChangePayBasis;
  previousBaseWage: string;
  newBaseWage: string;
  previousHourlyRate: string | null;
  newHourlyRate: string | null;
  previousPieceRate: string | null;
  newPieceRate: string | null;
}): boolean {
  return (
    spec.previousPayBasis !== spec.newPayBasis ||
    !moneyEqualNullable(spec.previousBaseWage, spec.newBaseWage) ||
    !moneyEqualNullable(spec.previousHourlyRate, spec.newHourlyRate) ||
    !moneyEqualNullable(spec.previousPieceRate, spec.newPieceRate)
  );
}

export function rowHasPayChange(row: Pick<
  RawLifecycleChangeRow,
  | 'previous_pay_basis'
  | 'new_pay_basis'
  | 'previous_base_wage'
  | 'new_base_wage'
  | 'previous_hourly_rate'
  | 'new_hourly_rate'
  | 'previous_piece_rate'
  | 'new_piece_rate'
>): boolean {
  if (
    row.new_pay_basis === null &&
    row.new_base_wage === null &&
    row.new_hourly_rate === null &&
    row.new_piece_rate === null
  ) {
    return false;
  }
  if (row.new_pay_basis !== null && row.new_pay_basis !== row.previous_pay_basis) return true;
  if (row.new_base_wage !== null && !moneyEqualNullable(row.previous_base_wage, row.new_base_wage)) return true;
  if (row.new_hourly_rate !== null && !moneyEqualNullable(row.previous_hourly_rate, row.new_hourly_rate)) return true;
  if (row.new_piece_rate !== null && !moneyEqualNullable(row.previous_piece_rate, row.new_piece_rate)) return true;
  return false;
}

/**
 * Validates that `newManagerEmployeeId` is an active, non-erased employee in the same legal entity
 * and does NOT introduce a direct or arbitrary-depth transitive reporting cycle (`A -> B -> ... -> A`).
 */
export async function assertValidManagerAssignment(
  trx: Trx,
  orgId: string,
  legalEntityId: string,
  employeeId: string,
  newManagerEmployeeId: string,
): Promise<void> {
  if (newManagerEmployeeId === employeeId) {
    throw new DomainError(
      'HR_MANAGER_CYCLE_DETECTED',
      409,
      'Nhân viên không thể tự làm quản lý trực tiếp của chính mình',
    );
  }

  const manager = await trx
    .selectFrom('ludy_hr.payroll_employee')
    .select(['id', 'legal_entity_id', 'status', 'erased_at'])
    .where('org_id', '=', orgId)
    .where('id', '=', newManagerEmployeeId)
    .executeTakeFirst();

  if (!manager || manager.erased_at !== null) {
    throw new DomainError('HR_MANAGER_NOT_FOUND', 404, 'Không tìm thấy nhân viên quản lý được chọn');
  }
  if (manager.legal_entity_id !== legalEntityId) {
    throw new DomainError(
      'HR_MANAGER_CROSS_ENTITY',
      400,
      'Người quản lý trực tiếp phải thuộc cùng pháp nhân với nhân viên',
    );
  }
  if (manager.status !== 'active') {
    throw new DomainError(
      'HR_MANAGER_NOT_ACTIVE',
      409,
      'Người quản lý trực tiếp phải đang làm việc (không ở trạng thái đã nghỉ việc)',
    );
  }

  const cycleCheck = await sql<{ found: number }>`
    WITH RECURSIVE chain(emp_id, mgr_id, path, depth) AS (
      SELECT e.id, e.manager_employee_id, ARRAY[e.id], 1
      FROM ludy_hr.payroll_employee e
      WHERE e.org_id = ${orgId}::uuid
        AND e.legal_entity_id = ${legalEntityId}::uuid
        AND e.id = ${newManagerEmployeeId}::uuid
      UNION ALL
      SELECT p.id, p.manager_employee_id, c.path || p.id, c.depth + 1
      FROM ludy_hr.payroll_employee p
      INNER JOIN chain c ON p.id = c.mgr_id
      WHERE p.org_id = ${orgId}::uuid
        AND p.legal_entity_id = ${legalEntityId}::uuid
        AND NOT (p.id = ANY(c.path))
        AND c.depth < ${MANAGER_GRAPH_MAX_DEPTH}
    )
    SELECT 1 AS found
    FROM chain
    WHERE emp_id = ${employeeId}::uuid OR mgr_id = ${employeeId}::uuid
    LIMIT 1
  `.execute(trx);

  if (cycleCheck.rows.length > 0) {
    throw new DomainError(
      'HR_MANAGER_CYCLE_DETECTED',
      409,
      'Không thể gán quản lý này vì tạo thành vòng lặp quản lý (reporting cycle)',
    );
  }
}

export async function lockManagerGraph(
  trx: Trx,
  orgId: string,
  legalEntityId: string,
): Promise<void> {
  await sql`
    SELECT pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(${`hr.manager_graph:${orgId}:${legalEntityId}`}, 0)
    )
  `.execute(trx);
}

function mapSnapshotFromCalculation(
  localizationPack: LocalizationPack,
  currency: string,
  terms: {
    payBasis: HrJobPayChangePayBasis;
    baseWage: string;
    hourlyRate: string | null;
    pieceRate: string | null;
  },
  calc: PayrollCalculation,
): HrJobPayChangeSnapshotFigure {
  const minorUnits = payrollCurrencyMinorUnits(currency);
  const fmt = (v: ReturnType<typeof money>) => formatPayrollAmount(v, minorUnits);
  const employeeDeductions =
    localizationPack === 'global'
      ? fmt(money(calc.breakdown.deductions.total))
      : fmt(money(calc.employeeInsurance));
  const employerStatutoryCost =
    localizationPack === 'global'
      ? fmt(money(0))
      : fmt(money(calc.employerInsurance).plus(calc.unionFee));

  return {
    payBasis: terms.payBasis,
    baseWage: fmt(money(terms.baseWage)),
    hourlyRate: terms.hourlyRate !== null ? fmt(money(terms.hourlyRate)) : null,
    pieceRate: terms.pieceRate !== null ? fmt(money(terms.pieceRate)) : null,
    gross: fmt(money(calc.gross)),
    employeeDeductions,
    taxWithholding: fmt(money(calc.pit)),
    net: fmt(money(calc.net)),
    employerStatutoryCost,
    totalEmployerCost: fmt(money(calc.employerCost)),
  };
}

const MAX_NUMERIC_14_2 = money('999999999999.99');

export function dayBeforeIso(dateIso: string): string {
  const [y, m, d] = dateIso.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  dt.setUTCDate(dt.getUTCDate() - 1);
  return dt.toISOString().slice(0, 10);
}

function dayAfterIso(dateIso: string): string {
  const [y, m, d] = dateIso.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  dt.setUTCDate(dt.getUTCDate() + 1);
  return dt.toISOString().slice(0, 10);
}

export function assertFitsNumeric14_2(value: string, fieldLabel: string): void {
  const dec = money(value);
  if (dec.greaterThan(MAX_NUMERIC_14_2)) {
    throw new DomainError(
      'HR_ALLOWANCE_AMOUNT_INVALID',
      422,
      `${fieldLabel} vượt quá giới hạn tối đa cho phép (999999999999.99)`,
    );
  }
  if (!dec.equals(dec.toDecimalPlaces(2))) {
    throw new DomainError(
      'HR_LIFECYCLE_CHANGE_AMOUNT_PRECISION',
      422,
      `${fieldLabel} vượt quá 2 chữ số thập phân được hỗ trợ lưu trữ`,
    );
  }
}

export function rowHasAllowanceChanges(row: Pick<RawLifecycleChangeRow, 'allowance_changes'>): boolean {
  return Array.isArray(row.allowance_changes) && row.allowance_changes.length > 0;
}

function normalizeAllowanceId(id: string | null | undefined): string | null {
  return id === null || id === undefined ? null : id.toLowerCase();
}

function normalizeAllowanceChange(
  item: HrPerformanceCompAllowanceChange,
): HrPerformanceCompAllowanceChange {
  const allowanceId = normalizeAllowanceId(item.allowanceId);
  return item.op === 'upsert' ? { ...item, allowanceId } : { ...item, allowanceId };
}

function parseStoredAllowanceChanges(raw: unknown): HrPerformanceCompAllowanceChange[] {
  const parsed = zHrPerformanceCompAllowanceChangeList.safeParse(raw);
  if (!parsed.success) {
    throw new DomainError(
      'HR_LIFECYCLE_CHANGE_ALLOWANCE_INVALID',
      422,
      'Danh sách thay đổi phụ cấp định kỳ không hợp lệ',
    );
  }
  return parsed.data.map(normalizeAllowanceChange);
}

async function hasAppliedOtherAllowanceSuccessor(
  trx: Trx,
  orgId: string,
  legalEntityId: string,
  employeeId: string,
  allowanceId: string,
  successorFrom: string,
): Promise<boolean> {
  const normalizedAllowanceId = allowanceId.toLowerCase();
  const { rows } = await sql<{ found: number }>`
    SELECT 1 AS found
      FROM ludy_hr.employee_lifecycle_change c
     WHERE c.org_id = ${orgId}::uuid
       AND c.legal_entity_id = ${legalEntityId}::uuid
       AND c.employee_id = ${employeeId}::uuid
       AND c.status = 'applied'
       AND c.allowance_changes IS NOT NULL
       AND EXISTS (
         SELECT 1
           FROM pg_catalog.jsonb_array_elements(c.allowance_changes) AS elem
          WHERE elem ->> 'op' = 'upsert'
            AND pg_catalog.lower(elem ->> 'allowanceId') = ${normalizedAllowanceId}
            AND elem ->> 'effectiveFrom' = ${successorFrom}
       )
     LIMIT 1
  `.execute(trx);
  return rows.length > 0;
}

/**
 * Validates recurring allowance revisions against org currency, numeric(14, 2) storage bounds,
 * payroll-month boundary alignment (day 01 of `payrollEffectiveMonth`), VN statutory tax-exempt
 * caps (skipped on Global pack where 0 <= taxExemptAmount <= amount still holds), and non-`other`
 * code uniqueness.
 */
export async function validateAllowanceChangesForOrg(
  trx: Trx,
  orgId: string,
  legalEntityId: string,
  employeeId: string,
  effectiveOn: string,
  currency: string,
  localizationPack: LocalizationPack,
  items: readonly HrPerformanceCompAllowanceChange[],
  opts?: { allowSatisfiedDeactivate?: boolean },
): Promise<HrPerformanceCompAllowanceChange[]> {
  const { payrollEffectiveMonth } = resolvePayrollEffectiveMonth(effectiveOn);
  const payrollBoundary = `${payrollEffectiveMonth}-01`;
  const defaultDeactivateTo = dayBeforeIso(payrollBoundary);

  const seenUpsertCodes = new Set<string>();
  const seenUpsertAllowanceIds = new Set<string>();
  const deactivatingIds = new Set<string>();
  const deactivatingIdCutoff = new Map<string, string>();
  const deactivatingCodeCutoff = new Map<string, string>();
  const normalized: HrPerformanceCompAllowanceChange[] = [];

  for (const item of items) {
    if (item.op === 'deactivate') {
      const allowanceId = normalizeAllowanceId(item.allowanceId);
      const effTo = item.effectiveTo ?? defaultDeactivateTo;
      if (allowanceId) {
        const existing = await trx
          .selectFrom('ludy_hr.recurring_allowance')
          .select(['id', 'code', 'legal_entity_id', 'employee_id', 'active', 'effective_to'])
          .where('org_id', '=', orgId)
          .where('id', '=', allowanceId)
          .executeTakeFirst();
        if (
          !existing ||
          existing.legal_entity_id !== legalEntityId ||
          existing.employee_id !== employeeId ||
          existing.code !== item.code
        ) {
          throw new DomainError(
            'HR_RECURRING_ALLOWANCE_NOT_FOUND',
            404,
            'Không tìm thấy khoản phụ cấp định kỳ cần ngưng hiệu lực',
          );
        }
        const existingId = existing.id.toLowerCase();
        const existingTo = existing.effective_to !== null ? iso(existing.effective_to) : null;
        if (!existing.active || (existingTo !== null && existingTo < effTo)) {
          let alreadySatisfied = false;
          if (opts?.allowSatisfiedDeactivate) {
            if (item.code === 'other') {
              const superseded =
                existingTo !== null &&
                (await hasAppliedOtherAllowanceSuccessor(
                  trx,
                  orgId,
                  legalEntityId,
                  employeeId,
                  existingId,
                  dayAfterIso(existingTo),
                ));
              alreadySatisfied = !superseded;
            } else {
              const successor = await trx
                .selectFrom('ludy_hr.recurring_allowance')
                .select('id')
                .where('org_id', '=', orgId)
                .where('legal_entity_id', '=', legalEntityId)
                .where('employee_id', '=', employeeId)
                .where('code', '=', item.code)
                .where('active', '=', true)
                .where((eb) =>
                  eb.or([eb('effective_from', 'is', null), eb('effective_from', '<=', dayAfterIso(effTo))]),
                )
                .where((eb) =>
                  eb.or([eb('effective_to', 'is', null), eb('effective_to', '>', effTo)]),
                )
                .limit(1)
                .executeTakeFirst();
              alreadySatisfied = successor === undefined;
            }
          }
          if (!alreadySatisfied) {
            throw new DomainError(
              'HR_ALLOWANCE_SUPERSEDED',
              409,
              'Khoản phụ cấp định kỳ được tham chiếu đã ngưng hiệu lực hoặc đã được thay thế; hãy tải lại và chọn bản ghi hiện hành',
            );
          }
        }
        if (existingTo !== null && existingTo === effTo) {
          const successorFrom = dayAfterIso(existingTo);
          const hasSuccessor =
            item.code === 'other'
              ? await hasAppliedOtherAllowanceSuccessor(
                  trx,
                  orgId,
                  legalEntityId,
                  employeeId,
                  existingId,
                  successorFrom,
                )
              : (await trx
                  .selectFrom('ludy_hr.recurring_allowance')
                  .select('id')
                  .where('org_id', '=', orgId)
                  .where('legal_entity_id', '=', legalEntityId)
                  .where('employee_id', '=', employeeId)
                  .where('code', '=', item.code)
                  .where('active', '=', true)
                  .where('effective_from', '=', successorFrom)
                  .limit(1)
                  .executeTakeFirst()) !== undefined;
          if (hasSuccessor) {
            throw new DomainError(
              'HR_ALLOWANCE_SUPERSEDED',
              409,
              'Khoản phụ cấp định kỳ được tham chiếu đã được thay thế bằng bản ghi mới hơn; hãy tải lại và chọn bản ghi hiện hành',
            );
          }
        }
        deactivatingIds.add(existingId);
        const prev = deactivatingIdCutoff.get(existingId);
        if (prev === undefined || effTo < prev) {
          deactivatingIdCutoff.set(existingId, effTo);
        }
      } else {
        const prev = deactivatingCodeCutoff.get(item.code);
        if (prev === undefined || effTo < prev) {
          deactivatingCodeCutoff.set(item.code, effTo);
        }
      }
      if (item.effectiveTo !== undefined && item.effectiveTo !== null && item.effectiveTo < defaultDeactivateTo) {
        throw new DomainError(
          'HR_ALLOWANCE_BACKDATE_UNSUPPORTED',
          422,
          'Không thể lùi ngày kết thúc phụ cấp về trước ngày hiệu lực của kỳ lương thay đổi',
        );
      }
      normalized.push({
        op: 'deactivate',
        allowanceId,
        code: item.code,
        effectiveTo: effTo,
      });
    }
  }

  for (const item of items) {
    if (item.op !== 'upsert') continue;
    const allowanceId = normalizeAllowanceId(item.allowanceId);
    if (item.code !== 'other') {
      if (seenUpsertCodes.has(item.code)) {
        throw new DomainError(
          'HR_ALLOWANCE_DUPLICATE_ACTIVE',
          422,
          'Không thể cập nhật trùng hai khoản phụ cấp định kỳ cùng loại trong một đề xuất',
        );
      }
      seenUpsertCodes.add(item.code);
    }
    if (allowanceId) {
      if (seenUpsertAllowanceIds.has(allowanceId)) {
        throw new DomainError(
          'HR_ALLOWANCE_DUPLICATE_ACTIVE',
          422,
          'Không thể cập nhật trùng cùng một khoản phụ cấp định kỳ trong một đề xuất',
        );
      }
      seenUpsertAllowanceIds.add(allowanceId);
    }

    assertCurrencyPrecision(item.amount, currency, `Phụ cấp ${item.code}`);
    assertFitsNumeric14_2(item.amount, `Phụ cấp ${item.code}`);
    if (item.taxExemptAmount !== undefined && item.taxExemptAmount !== null) {
      assertCurrencyPrecision(item.taxExemptAmount, currency, `Phần miễn thuế phụ cấp ${item.code}`);
      assertFitsNumeric14_2(item.taxExemptAmount, `Phần miễn thuế phụ cấp ${item.code}`);
    }

    const effFrom = item.effectiveFrom ?? payrollBoundary;
    if (effFrom !== payrollBoundary) {
      throw new DomainError(
        'HR_ALLOWANCE_DATE_MISMATCH',
        422,
        'Ngày bắt đầu hiệu lực phụ cấp phải trùng với ngày 01 của kỳ lương áp dụng thay đổi',
      );
    }
    const effTo = item.effectiveTo ?? null;
    if (effTo !== null && effTo < effFrom) {
      throw new DomainError(
        'HR_ALLOWANCE_DATES_INVALID',
        422,
        'Ngày kết thúc phụ cấp phải bằng hoặc sau ngày bắt đầu hiệu lực',
      );
    }

    const refMonth = effFrom.slice(0, 7);
    let amountStr: string;
    let exemptStr: string;
    if (localizationPack === 'vn') {
      const split = resolveValidatedAllowanceSplit(
        item.code,
        item.amount,
        item.taxExemptAmount ?? undefined,
        refMonth,
      );
      amountStr = money(split.amount).toDecimalPlaces(2).toFixed(2);
      exemptStr = money(split.taxExemptAmount).toDecimalPlaces(2).toFixed(2);
    } else {
      const amountDec = money(item.amount).toDecimalPlaces(2);
      if (!amountDec.greaterThan(0)) {
        throw new DomainError('HR_ALLOWANCE_AMOUNT_INVALID', 422, 'Số tiền phụ cấp phải lớn hơn 0');
      }
      const exemptDec =
        item.taxExemptAmount !== undefined && item.taxExemptAmount !== null
          ? money(item.taxExemptAmount).toDecimalPlaces(2)
          : money('0');
      if (exemptDec.isNegative() || exemptDec.greaterThan(amountDec)) {
        throw new DomainError(
          'HR_ALLOWANCE_EXEMPT_EXCEEDS_AMOUNT',
          422,
          'Phần miễn thuế không được âm hoặc lớn hơn tổng mức phụ cấp',
        );
      }
      amountStr = amountDec.toFixed(2);
      exemptStr = exemptDec.toFixed(2);
    }

    let existingById:
      | {
          id: string;
          code: string;
          legal_entity_id: string;
          employee_id: string;
          active: boolean;
          effective_from: Date | string | null;
          effective_to: Date | string | null;
        }
      | undefined;

    if (allowanceId) {
      if (deactivatingIds.has(allowanceId)) {
        throw new DomainError(
          'HR_ALLOWANCE_CONFLICT',
          422,
          'Không thể vừa cập nhật vừa ngưng hiệu lực cùng một khoản phụ cấp',
        );
      }
      const existing = await trx
        .selectFrom('ludy_hr.recurring_allowance')
        .select(['id', 'code', 'legal_entity_id', 'employee_id', 'active', 'effective_from', 'effective_to'])
        .where('org_id', '=', orgId)
        .where('id', '=', allowanceId)
        .executeTakeFirst();
      if (
        !existing ||
        existing.legal_entity_id !== legalEntityId ||
        existing.employee_id !== employeeId ||
        existing.code !== item.code
      ) {
        throw new DomainError(
          'HR_RECURRING_ALLOWANCE_NOT_FOUND',
          404,
          'Không tìm thấy khoản phụ cấp định kỳ cần cập nhật',
        );
      }
      const existingTo = existing.effective_to !== null ? iso(existing.effective_to) : null;
      if (item.code === 'other' && (!existing.active || (existingTo !== null && existingTo < effFrom))) {
        throw new DomainError(
          'HR_ALLOWANCE_SUPERSEDED',
          409,
          'Khoản phụ cấp định kỳ được tham chiếu đã ngưng hiệu lực hoặc đã được thay thế; hãy tải lại và chọn bản ghi hiện hành',
        );
      }
      existingById = existing;
    }

    // Mirror Step 1 of applyAllowanceChangesLocked so simulate, propose, approve, and apply_due
    // all reject future-row overlaps and temporary-overwrite conflicts identically.
    const previewAfterDeactivate = (r: {
      id: string;
      active: boolean;
      effective_from: Date | string | null;
      effective_to: Date | string | null;
    }): { active: boolean; effectiveFrom: string | null; effectiveTo: string | null } => {
      const rf = r.effective_from !== null ? iso(r.effective_from) : null;
      let rt = r.effective_to !== null ? iso(r.effective_to) : null;
      const byIdCutoff = deactivatingIdCutoff.get(r.id.toLowerCase());
      const byCodeCutoff = deactivatingCodeCutoff.get(item.code);
      const cutoffs = [byIdCutoff, byCodeCutoff].filter((c): c is string => c !== undefined).sort();
      if (cutoffs.length > 0) {
        const cutoff = cutoffs[0]!;
        if (rt === null || rt > cutoff) {
          if (rf !== null && rf > cutoff) {
            return { active: false, effectiveFrom: rf, effectiveTo: rt };
          }
          rt = cutoff;
        }
      }
      return { active: r.active, effectiveFrom: rf, effectiveTo: rt };
    };

    let coveringPreview:
      | { active: boolean; effectiveFrom: string | null; effectiveTo: string | null }
      | undefined;

    if (item.code !== 'other') {
      const activeRows = await trx
        .selectFrom('ludy_hr.recurring_allowance')
        .select(['id', 'active', 'effective_from', 'effective_to'])
        .where('org_id', '=', orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('employee_id', '=', employeeId)
        .where('code', '=', item.code)
        .where('active', '=', true)
        .orderBy('effective_from', 'asc')
        .execute();

      const remaining = activeRows.map(previewAfterDeactivate).filter((r) => r.active);
      const futureOverlap = remaining.find(
        (r) =>
          r.effectiveFrom !== null &&
          r.effectiveFrom > effFrom &&
          dateRangesOverlap(r.effectiveFrom, r.effectiveTo, effFrom, effTo),
      );
      if (futureOverlap) {
        throw new DomainError(
          'HR_ALLOWANCE_DATE_OVERLAP',
          409,
          'Đã có khoản phụ cấp cùng loại được lên lịch cho ngày hiệu lực sau; hãy kết thúc khoản mới trước ngày đó hoặc hủy lịch tương lai',
        );
      }

      coveringPreview = remaining.find(
        (r) =>
          (r.effectiveFrom === null || r.effectiveFrom <= effFrom) &&
          (r.effectiveTo === null || r.effectiveTo >= effFrom),
      );
    }

    if (!coveringPreview && existingById) {
      const existingTo = existingById.effective_to !== null ? iso(existingById.effective_to) : null;
      if (!existingById.active || (existingTo !== null && existingTo < effFrom)) {
        throw new DomainError(
          'HR_ALLOWANCE_SUPERSEDED',
          409,
          'Khoản phụ cấp định kỳ được tham chiếu đã ngưng hiệu lực hoặc đã được thay thế; hãy tải lại và chọn bản ghi hiện hành',
        );
      }
      const preview = previewAfterDeactivate(existingById);
      if (preview.active) {
        if (preview.effectiveFrom !== null && preview.effectiveFrom > effFrom) {
          throw new DomainError(
            'HR_ALLOWANCE_DATE_OVERLAP',
            409,
            'Không thể ghi đè khoản phụ cấp có ngày hiệu lực sau ngày áp dụng đề xuất',
          );
        }
        if (dateRangesOverlap(preview.effectiveFrom, preview.effectiveTo, effFrom, effTo)) {
          coveringPreview = preview;
        }
      }
    }

    if (
      coveringPreview &&
      coveringPreview.effectiveFrom !== effFrom &&
      effTo !== null &&
      (coveringPreview.effectiveTo === null || coveringPreview.effectiveTo > effTo)
    ) {
      throw new DomainError(
        'HR_ALLOWANCE_TEMP_OVERWRITE_CONFLICT',
        422,
        'Phụ cấp tạm thời có ngày kết thúc sẽ làm ngưng khoản phụ cấp dài hạn hiện tại; hãy bỏ ngày kết thúc hoặc ngưng khoản cũ riêng',
      );
    }

    normalized.push({
      op: 'upsert',
      allowanceId,
      code: item.code,
      label: item.label.trim(),
      amount: amountStr,
      taxExemptAmount: exemptStr,
      namedInContract: item.namedInContract,
      calcBasis: item.calcBasis,
      prorateCapDays:
        item.calcBasis === 'per_worked_day' ? (item.prorateCapDays ?? null) : null,
      effectiveFrom: effFrom,
      effectiveTo: effTo,
    });
  }

  return normalized;
}

/**
 * Atomically applies `employee_lifecycle_change.allowance_changes` to `ludy_hr.recurring_allowance`
 * while preserving historical rows for earlier unpaid payroll months:
 * - `deactivate` end-dates the existing row (`active = true`, `effective_to = effTo`) unless the row
 *   had not started yet (`effective_from > effTo`), in which case it sets `active = false`.
 * - `upsert` end-dates an earlier overlapping row the day before `effFrom` and inserts a NEW row
 *   starting on `effFrom` (or updates in place when `existing.effective_from >= effFrom`).
 */
export async function applyAllowanceChangesLocked(
  ctx: CommandContext,
  callerUserId: string,
  spec: {
    legalEntityId: string;
    employeeId: string;
    effectiveOn: string;
    currency: string;
    localizationPack: LocalizationPack;
    rawAllowanceChanges: unknown;
    excludeChangeId?: string | undefined;
  },
): Promise<{ applied: number; affectedMonths: string[] }> {
  const { payrollEffectiveMonth } = resolvePayrollEffectiveMonth(spec.effectiveOn);
  const payrollBoundary = `${payrollEffectiveMonth}-01`;
  const defaultDeactivateTo = dayBeforeIso(payrollBoundary);

  const parsed = parseStoredAllowanceChanges(spec.rawAllowanceChanges);
  const validated = await validateAllowanceChangesForOrg(
    ctx.trx,
    ctx.orgId,
    spec.legalEntityId,
    spec.employeeId,
    spec.effectiveOn,
    spec.currency,
    spec.localizationPack,
    parsed,
    { allowSatisfiedDeactivate: true },
  );
  if (spec.excludeChangeId) {
    await assertNoEarlierOverlappingScheduledUpsert(
      ctx.trx,
      ctx.orgId,
      spec.employeeId,
      spec.excludeChangeId,
      spec.effectiveOn,
      validated,
    );
  }

  const affectedMonths = new Set<string>([payrollEffectiveMonth]);
  for (const item of validated) {
    if (item.op === 'upsert' && item.effectiveFrom) {
      affectedMonths.add(item.effectiveFrom.slice(0, 7));
    }
  }
  const sortedMonths = [...affectedMonths].sort();
  for (const month of sortedMonths) {
    await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, spec.legalEntityId, month);
  }

  let applied = 0;
  const deactivatedIds = new Set<string>();

  try {
    // 1. Deactivations first (preserving prior-month eligibility via effective_to; never extending ended history rows).
    for (const item of validated) {
      if (item.op !== 'deactivate') continue;
      let targetQuery = ctx.trx
        .selectFrom('ludy_hr.recurring_allowance')
        .select(['id', 'active', 'effective_from', 'effective_to'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', spec.legalEntityId)
        .where('employee_id', '=', spec.employeeId)
        .where('code', '=', item.code);
      if (item.allowanceId) {
        targetQuery = targetQuery.where('id', '=', item.allowanceId);
      } else {
        targetQuery = targetQuery.where('active', '=', true);
      }
      const existingRows = await targetQuery.forUpdate().execute();
      const rawEffTo = item.effectiveTo ?? defaultDeactivateTo;
      for (const existing of existingRows) {
        if (!existing.active) {
          continue;
        }
        const existingFrom = existing.effective_from !== null ? iso(existing.effective_from) : null;
        const existingTo = existing.effective_to !== null ? iso(existing.effective_to) : null;
        // Skip historical rows that already ended on or before rawEffTo so we never stretch or collide with newer rows.
        if (existingTo !== null && existingTo <= rawEffTo) {
          continue;
        }
        if (existingFrom !== null && existingFrom > rawEffTo) {
          // Allowance had not yet started: safe to deactivate immediately.
          await ctx.trx
            .updateTable('ludy_hr.recurring_allowance')
            .set({ active: false, updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', existing.id)
            .execute();
        } else {
          // Keep active = true and shorten effective_to so earlier unpaid months still pay this row.
          await ctx.trx
            .updateTable('ludy_hr.recurring_allowance')
            .set({ effective_to: rawEffTo, updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', existing.id)
            .execute();
        }
        deactivatedIds.add(existing.id);
        applied += 1;
      }
    }

    // 2. Upserts: split only the row covering effFrom; update in place only when effective_from === effFrom;
    //    never overwrite a later-dated future row (reject with HR_ALLOWANCE_DATE_OVERLAP instead).
    for (const item of validated) {
      if (item.op !== 'upsert') continue;
      const effFrom = item.effectiveFrom ?? payrollBoundary;
      const effTo = item.effectiveTo ?? null;
      const taxExempt = item.taxExemptAmount ?? '0.00';
      const prevDay = dayBeforeIso(effFrom);

      let covering:
        | { id: string; effective_from: Date | string | null; effective_to: Date | string | null; active: boolean }
        | undefined;

      if (item.code !== 'other') {
        const activeRows = await ctx.trx
          .selectFrom('ludy_hr.recurring_allowance')
          .select(['id', 'effective_from', 'effective_to', 'active'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', spec.legalEntityId)
          .where('employee_id', '=', spec.employeeId)
          .where('code', '=', item.code)
          .where('active', '=', true)
          .orderBy('effective_from', 'asc')
          .forUpdate()
          .execute();

        const futureOverlap = activeRows.find((r) => {
          const rf = r.effective_from !== null ? iso(r.effective_from) : null;
          const rt = r.effective_to !== null ? iso(r.effective_to) : null;
          return rf !== null && rf > effFrom && dateRangesOverlap(rf, rt, effFrom, effTo);
        });
        if (futureOverlap) {
          throw new DomainError(
            'HR_ALLOWANCE_DATE_OVERLAP',
            409,
            'Đã có khoản phụ cấp cùng loại được lên lịch cho ngày hiệu lực sau; hãy kết thúc khoản mới trước ngày đó hoặc hủy lịch tương lai',
          );
        }

        covering = activeRows.find((r) => {
          const rf = r.effective_from !== null ? iso(r.effective_from) : null;
          const rt = r.effective_to !== null ? iso(r.effective_to) : null;
          return (rf === null || rf <= effFrom) && (rt === null || rt >= effFrom);
        });
      }

      if (!covering && item.allowanceId) {
        const byId = await ctx.trx
          .selectFrom('ludy_hr.recurring_allowance')
          .select(['id', 'effective_from', 'effective_to', 'active'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', spec.legalEntityId)
          .where('employee_id', '=', spec.employeeId)
          .where('id', '=', item.allowanceId)
          .forUpdate()
          .executeTakeFirst();
        if (byId) {
          const rf = byId.effective_from !== null ? iso(byId.effective_from) : null;
          const rt = byId.effective_to !== null ? iso(byId.effective_to) : null;
          if (!deactivatedIds.has(byId.id) && (!byId.active || (rt !== null && rt < effFrom))) {
            throw new DomainError(
              'HR_ALLOWANCE_SUPERSEDED',
              409,
              'Khoản phụ cấp định kỳ được tham chiếu đã ngưng hiệu lực hoặc đã được thay thế; hãy tải lại và chọn bản ghi hiện hành',
            );
          }
          if (byId.active) {
            if (rf !== null && rf > effFrom) {
              throw new DomainError(
                'HR_ALLOWANCE_DATE_OVERLAP',
                409,
                'Không thể ghi đè khoản phụ cấp có ngày hiệu lực sau ngày áp dụng đề xuất',
              );
            }
            if (dateRangesOverlap(rf, rt, effFrom, effTo)) {
              covering = byId;
            }
          }
        }
      }

      if (covering) {
        const existingFrom = covering.effective_from !== null ? iso(covering.effective_from) : null;
        if (existingFrom === effFrom) {
          await ctx.trx
            .updateTable('ludy_hr.recurring_allowance')
            .set({
              label: item.label,
              amount: item.amount,
              tax_exempt_amount: taxExempt,
              named_in_contract: item.namedInContract,
              calc_basis: item.calcBasis,
              prorate_cap_days: item.prorateCapDays ?? null,
              active: true,
              effective_from: effFrom,
              effective_to: effTo,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('legal_entity_id', '=', spec.legalEntityId)
            .where('employee_id', '=', spec.employeeId)
            .where('id', '=', covering.id)
            .execute();
        } else {
          const existingTo = covering.effective_to !== null ? iso(covering.effective_to) : null;
          if (effTo !== null && (existingTo === null || existingTo > effTo)) {
            throw new DomainError(
              'HR_ALLOWANCE_TEMP_OVERWRITE_CONFLICT',
              422,
              'Phụ cấp tạm thời có ngày kết thúc sẽ làm ngưng khoản phụ cấp dài hạn hiện tại; hãy bỏ ngày kết thúc hoặc ngưng khoản cũ riêng',
            );
          }
          // Preserve history for earlier unpaid payroll months: end-date covering row, insert new row.
          await ctx.trx
            .updateTable('ludy_hr.recurring_allowance')
            .set({ effective_to: prevDay, updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', covering.id)
            .execute();
          await ctx.trx
            .insertInto('ludy_hr.recurring_allowance')
            .values({
              org_id: ctx.orgId,
              legal_entity_id: spec.legalEntityId,
              employee_id: spec.employeeId,
              code: item.code,
              label: item.label,
              amount: item.amount,
              tax_exempt_amount: taxExempt,
              named_in_contract: item.namedInContract,
              calc_basis: item.calcBasis,
              prorate_cap_days: item.prorateCapDays ?? null,
              active: true,
              effective_from: effFrom,
              effective_to: effTo,
              created_by: callerUserId,
              created_at: ctx.now,
              updated_at: ctx.now,
            })
            .execute();
        }
      } else {
        await ctx.trx
          .insertInto('ludy_hr.recurring_allowance')
          .values({
            org_id: ctx.orgId,
            legal_entity_id: spec.legalEntityId,
            employee_id: spec.employeeId,
            code: item.code,
            label: item.label,
            amount: item.amount,
            tax_exempt_amount: taxExempt,
            named_in_contract: item.namedInContract,
            calc_basis: item.calcBasis,
            prorate_cap_days: item.prorateCapDays ?? null,
            active: true,
            effective_from: effFrom,
            effective_to: effTo,
            created_by: callerUserId,
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .execute();
      }
      applied += 1;
    }
  } catch (err) {
    if (
      typeof err === 'object' &&
      err !== null &&
      'code' in err &&
      (err as { code?: unknown }).code === '23505'
    ) {
      throw new DomainError(
        'HR_ALLOWANCE_DATE_OVERLAP',
        409,
        'Khoảng thời gian hiệu lực phụ cấp bị trùng với một khoản phụ cấp đang hoạt động khác',
      );
    }
    throw err;
  }

  return { applied, affectedMonths: sortedMonths };
}

export async function computePreviewWithCalculations(
  trx: Trx,
  orgId: string,
  employee: {
    id: string;
    legal_entity_id: string;
    is_foreign: boolean;
  },
  baseline: CurrentEmploymentRow,
  input: {
    effectiveOn: string;
    newPayBasis?: HrJobPayChangePayBasis | null | undefined;
    newBaseWage?: string | null | undefined;
    newHourlyRate?: string | null | undefined;
    newPieceRate?: string | null | undefined;
  },
): Promise<{ preview: HrJobPayChangePreviewResult; beforeCalc: PayrollCalculation; afterCalc: PayrollCalculation }> {
  const locale = await readOrgLocaleAndCurrency(trx, orgId);
  const currency = locale.baseCurrency;
  const minorUnits = payrollCurrencyMinorUnits(currency);
  const fmt = (v: ReturnType<typeof money>) => formatPayrollAmount(v, minorUnits);

  assertCurrencyPrecision(input.newBaseWage, currency, 'Lương cơ bản mới');
  assertCurrencyPrecision(input.newHourlyRate, currency, 'Đơn giá giờ mới');
  assertCurrencyPrecision(input.newPieceRate, currency, 'Đơn giá sản phẩm mới');

  const beforePayBasis = baseline.pay_basis;
  const afterPayBasis: HrJobPayChangePayBasis = input.newPayBasis ?? beforePayBasis;

  const beforeBaseWage = baseline.base_wage;
  const afterBaseWage = input.newBaseWage ?? beforeBaseWage;

  const beforeHourlyRate = baseline.hourly_rate;
  const afterHourlyRate = input.newHourlyRate !== undefined ? input.newHourlyRate : beforeHourlyRate;

  const beforePieceRate = baseline.piece_rate;
  const afterPieceRate = input.newPieceRate !== undefined ? input.newPieceRate : beforePieceRate;

  assertPositiveBasisRate(afterPayBasis, afterHourlyRate, afterPieceRate);

  const payChanged = hasPayDiff({
    previousPayBasis: beforePayBasis,
    newPayBasis: afterPayBasis,
    previousBaseWage: beforeBaseWage,
    newBaseWage: afterBaseWage,
    previousHourlyRate: beforeHourlyRate,
    newHourlyRate: afterHourlyRate,
    previousPieceRate: beforePieceRate,
    newPieceRate: afterPieceRate,
  });

  const {
    payrollEffectiveMonth,
    isMidMonth,
    effectiveDay,
    daysInEffectiveMonth,
  } = resolvePayrollEffectiveMonth(input.effectiveOn);

  const scheduledHours = baseline.scheduled_hours_per_day ?? '8';
  const defaultWorkedHours = money(HR_DEFAULT_WORKING_DAYS).times(scheduledHours).toFixed();

  let beforeCalc: PayrollCalculation;
  let afterCalc: PayrollCalculation;

  if (locale.localizationPack === 'global') {
    const allRules = await loadActiveGlobalDeductionRules(
      trx,
      orgId,
      employee.legal_entity_id,
      [employee.id],
    );
    const rules = allRules.filter(
      (r) => r.appliesToAll || r.employeeId === employee.id,
    );

    const runGlobal = (spec: {
      payBasis: HrJobPayChangePayBasis;
      baseWage: string;
      hourlyRate: string | null;
      pieceRate: string | null;
    }): PayrollCalculation =>
      calculateGlobalPayroll(
        {
          payBasis: spec.payBasis,
          baseWage: spec.baseWage,
          ...(spec.hourlyRate !== null ? { hourlyRate: spec.hourlyRate } : {}),
          ...(spec.pieceRate !== null ? { pieceRate: spec.pieceRate } : {}),
        },
        {
          month: payrollEffectiveMonth,
          currency,
          standardWorkingDays: String(HR_DEFAULT_WORKING_DAYS),
          ...(spec.payBasis === 'hourly' ? { workedHours: defaultWorkedHours } : {}),
          ...(spec.payBasis === 'piece_rate' ? { pieceCount: '1', workedHours: defaultWorkedHours } : {}),
        },
        rules,
      );

    beforeCalc = runGlobal({
      payBasis: beforePayBasis,
      baseWage: beforeBaseWage,
      hourlyRate: beforeHourlyRate,
      pieceRate: beforePieceRate,
    });
    afterCalc = runGlobal({
      payBasis: afterPayBasis,
      baseWage: afterBaseWage,
      hourlyRate: afterHourlyRate,
      pieceRate: afterPieceRate,
    });
  } else {
    const mStart = `${payrollEffectiveMonth}-01`;
    const mEnd = `${payrollEffectiveMonth}-${String(calendarDaysInMonth(payrollEffectiveMonth)).padStart(2, '0')}`;
    const depRows = await trx
      .selectFrom('ludy_hr.payroll_dependent')
      .select(['id', 'registered_on', 'ended_on'])
      .where('org_id', '=', orgId)
      .where('employee_id', '=', employee.id)
      .execute();
    // Match payroll-run.ts peopleOf: count dependents overlapping the previewed payroll month.
    const depCount = depRows.filter((d) => {
      const reg = iso(d.registered_on);
      const end = d.ended_on ? iso(d.ended_on) : null;
      return reg <= mEnd && (end === null || end >= mStart);
    }).length;
    const allowanceRows = await trx
      .selectFrom('ludy_hr.recurring_allowance')
      .select([
        'code',
        'label',
        'amount',
        'tax_exempt_amount',
        'named_in_contract',
        'calc_basis',
        'prorate_cap_days',
        'effective_from',
        'effective_to',
      ])
      .where('org_id', '=', orgId)
      .where('legal_entity_id', '=', employee.legal_entity_id)
      .where('employee_id', '=', employee.id)
      .where('active', '=', true)
      .orderBy('id', 'asc')
      .execute();

    const activeAllowances: PayrollAllowance[] = [];
    for (const row of allowanceRows) {
      if (row.effective_from !== null && iso(row.effective_from) > mEnd) continue;
      if (row.effective_to !== null && iso(row.effective_to) < mStart) continue;
      if (activeAllowances.length >= 20) break;
      if (row.calc_basis === 'per_worked_day') {
        const calc = calculatePerWorkedDayAllowance({
          code: row.code,
          dailyRate: row.amount,
          dailyTaxExemptRate: row.tax_exempt_amount,
          workedDays: String(HR_DEFAULT_WORKING_DAYS),
          prorateCapDays: row.prorate_cap_days,
          month: payrollEffectiveMonth,
        });
        activeAllowances.push({
          label: row.label,
          amount: calc.amount,
          type: row.code === 'lunch' ? 'meal_cash' : 'other',
          namedInContract: row.named_in_contract,
          code: row.code,
          exemptAmount: calc.taxExemptAmount,
          prorateWithBase: false,
        });
      } else {
        activeAllowances.push({
          label: row.label,
          amount: toMoney(money(row.amount)),
          type: row.code === 'lunch' ? 'meal_cash' : 'other',
          namedInContract: row.named_in_contract,
          code: row.code,
          exemptAmount: toMoney(money(row.tax_exempt_amount)),
        });
      }
    }

    const runVn = (spec: {
      payBasis: HrJobPayChangePayBasis;
      baseWage: string;
      hourlyRate: string | null;
      pieceRate: string | null;
    }): PayrollCalculation =>
      calculatePayroll(
        {
          region: baseline.region,
          contract: baseline.contract_type,
          contractTermMonths: baseline.term_months,
          resident: baseline.tax_resident,
          isForeign: employee.is_foreign,
          insured: baseline.contract_type !== 'none',
          payBasis: spec.payBasis,
          baseWage: spec.baseWage,
          allowances: activeAllowances,
          ...(spec.hourlyRate !== null ? { hourlyRate: spec.hourlyRate } : {}),
          ...(spec.pieceRate !== null ? { pieceRate: spec.pieceRate } : {}),
        },
        {
          month: payrollEffectiveMonth,
          standardWorkingDays: String(HR_DEFAULT_WORKING_DAYS),
          dependents: Array.from({ length: depCount }, () => ({ ownMonthlyIncome: '0' })),
          ...(spec.payBasis === 'hourly' ? { workedHours: defaultWorkedHours } : {}),
          ...(spec.payBasis === 'piece_rate' ? { pieceCount: '1' } : {}),
        },
        PAYROLL_RULES,
      );

    beforeCalc = runVn({
      payBasis: beforePayBasis,
      baseWage: beforeBaseWage,
      hourlyRate: beforeHourlyRate,
      pieceRate: beforePieceRate,
    });
    afterCalc = runVn({
      payBasis: afterPayBasis,
      baseWage: afterBaseWage,
      hourlyRate: afterHourlyRate,
      pieceRate: afterPieceRate,
    });
  }

  const before = mapSnapshotFromCalculation(
    locale.localizationPack,
    currency,
    {
      payBasis: beforePayBasis,
      baseWage: beforeBaseWage,
      hourlyRate: beforeHourlyRate,
      pieceRate: beforePieceRate,
    },
    beforeCalc,
  );
  const after = mapSnapshotFromCalculation(
    locale.localizationPack,
    currency,
    {
      payBasis: afterPayBasis,
      baseWage: afterBaseWage,
      hourlyRate: afterHourlyRate,
      pieceRate: afterPieceRate,
    },
    afterCalc,
  );

  const grossDeltaDec = money(after.gross).minus(before.gross);
  const deltas = {
    gross: fmt(grossDeltaDec),
    employeeDeductions: fmt(money(after.employeeDeductions).minus(before.employeeDeductions)),
    taxWithholding: fmt(money(after.taxWithholding).minus(before.taxWithholding)),
    net: fmt(money(after.net).minus(before.net)),
    employerStatutoryCost: fmt(money(after.employerStatutoryCost).minus(before.employerStatutoryCost)),
    totalEmployerCost: fmt(money(after.totalEmployerCost).minus(before.totalEmployerCost)),
  };

  const remainingDays = daysInEffectiveMonth - effectiveDay + 1;
  const midMonthProRataDelta =
    isMidMonth && payChanged
      ? fmt(roundPayrollAmount(grossDeltaDec.times(remainingDays).div(daysInEffectiveMonth), minorUnits))
      : fmt(money(0));

  const beforeGrossDec = money(before.gross);
  const payDeltaPct = beforeGrossDec.gt(0)
    ? grossDeltaDec.div(beforeGrossDec).times(100).toDecimalPlaces(2).toFixed(2)
    : null;

  const isReduction = grossDeltaDec.lt(0);
  const isExtremeDelta = payDeltaPct !== null && money(payDeltaPct).abs().gte(25);
  // hr.job_pay_change.approve is R3 and always requires fresh MFA step-up.
  const requiresStepUpMfa = true;

  const riskFindings: HrJobPayChangeRiskFinding[] = [];

  if (locale.localizationPack === 'vn' && payChanged) {
    const failedMinWage = afterCalc.checks.find((c) => c.id === 'minimum_wage' && !c.ok);
    const minWageRule = ruleInForce(PAYROLL_RULES, 'minimum_wage', baseline.region, input.effectiveOn);
    if (
      failedMinWage ||
      (afterPayBasis === 'monthly' && minWageRule && money(afterBaseWage).lt(minWageRule.value.monthly))
    ) {
      const floorText = minWageRule ? ` (${toMoney(money(minWageRule.value.monthly))} VND)` : '';
      riskFindings.push({
        code: 'below_regional_min_wage',
        severity: 'blocking',
        detail: `New compensation is below statutory regional minimum wage for region ${baseline.region}${floorText}.`,
      });
    }
  }

  if (payChanged) {
    const lockRes = await sql<{ locked: boolean | null }>`
      SELECT ludy_hr.hr_stage6b_payroll_run_locked(
        ${orgId}::uuid,
        ${employee.legal_entity_id}::uuid,
        ${payrollEffectiveMonth}
      ) AS locked
    `.execute(trx);
    if (lockRes.rows[0]?.locked !== false) {
      riskFindings.push({
        code: 'locked_payroll_month_conflict',
        severity: 'blocking',
        detail: `Payroll run for ${payrollEffectiveMonth} is already approved/locked.`,
      });
    }
  }

  if (isExtremeDelta) {
    riskFindings.push({
      code: 'extreme_pay_delta',
      severity: 'warning',
      detail: `Proposed pay change alters monthly gross by ${payDeltaPct}% (threshold 25%).`,
    });
  }

  if (isReduction) {
    riskFindings.push({
      code: 'pay_reduction',
      severity: 'warning',
      detail: 'Proposed pay change reduces employee gross compensation; requires explicit consent and R3 step-up approval.',
    });
  }

  if (isMidMonth && payChanged) {
    riskFindings.push({
      code: 'mid_month_effective_proration',
      severity: 'info',
      detail: `Mid-month effective date (${input.effectiveOn}) activates in payroll run ${payrollEffectiveMonth}; estimated partial-month pro-rata delta is ${midMonthProRataDelta} ${currency}.`,
    });
  }

  const preview: HrJobPayChangePreviewResult = {
    employeeId: employee.id,
    legalEntityId: employee.legal_entity_id,
    localizationPack: locale.localizationPack,
    currency,
    effectiveOn: input.effectiveOn,
    payrollEffectiveMonth,
    isMidMonth,
    midMonthProRataDelta,
    hasPayChange: payChanged,
    requiresStepUpMfa,
    payDeltaPct,
    before,
    after,
    deltas,
    riskFindings,
  };
  return { preview, beforeCalc, afterCalc };
}

export function resolvePreservedProbationTerms(spec: {
  changeKind: HrJobPayChangeKind | null | undefined;
  effectiveOn: string;
  baselinePayBasis: HrJobPayChangePayBasis;
  nextPayBasis: HrJobPayChangePayBasis;
  probationRoleTier: HrProbationRoleTier | null;
  probationEndOn: Date | string | null;
  probationWage: string | null;
}): {
  probationRoleTier: HrProbationRoleTier | null;
  probationEndOn: string | null;
  probationWage: string | null;
} {
  const baselineProbationEndOn = spec.probationEndOn !== null ? iso(spec.probationEndOn) : null;
  const preserveProbation =
    spec.changeKind !== 'probation_conversion' &&
    baselineProbationEndOn !== null &&
    baselineProbationEndOn >= spec.effectiveOn;

  if (!preserveProbation) {
    return {
      probationRoleTier: null,
      probationEndOn: null,
      probationWage: null,
    };
  }

  if (spec.nextPayBasis !== spec.baselinePayBasis && spec.probationWage !== null) {
    throw new DomainError(
      'HR_LIFECYCLE_CHANGE_PROBATION_PAY_BASIS_CONFLICT',
      422,
      'Không thể đổi hình thức trả lương khi đang trong thời gian thử việc có mức lương thử việc riêng; hãy chuyển chính thức trước hoặc tạo hợp đồng mới',
    );
  }

  return {
    probationRoleTier: spec.probationRoleTier,
    probationEndOn: baselineProbationEndOn,
    probationWage: spec.probationWage,
  };
}

/**
 * Shared atomic application helper called from `hr.job_pay_change.approve` (when effective_on <= today)
 * and `hr.job_pay_change.apply_due`.
 *
 * Canonical lock order (matching `modules/hr/src/addendum-esign.ts`):
 *   1. `lockManagerGraph` (when any candidate sets `new_manager_employee_id`, sorted by `legal_entity_id`)
 *   2. `lockEmployeeErasure`
 *   3. `employee_lifecycle_change` FOR UPDATE (already held by caller)
 *   4. `contract_addendum` FOR UPDATE (when `contract_addendum_id` is set)
 */
async function applyLifecycleChangeLocked(
  ctx: CommandContext,
  callerUserId: string,
  change: RawLifecycleChangeRow,
  approveStamp: { approvedBy: string; approvedAt: Date; decisionNote: string | null } | null,
): Promise<RawLifecycleChangeRow> {
  const employee = await loadEmployee(ctx, change.employee_id);
  const effectiveOn = iso(change.effective_on);
  // Allow applying an already-approved scheduled change (apply_due: approveStamp === null)
  // for a mid-month/future leaver when effective_on <= ended_on so payroll for that month can
  // apply the due wage; erased employees are already rejected by loadEmployee above.
  if (employee.status !== 'active') {
    const endedOn = employee.ended_on !== null ? iso(employee.ended_on) : null;
    if (approveStamp !== null || endedOn === null || effectiveOn > endedOn) {
      requireActive(employee);
    }
  }

  if (change.new_manager_employee_id !== null) {
    await assertValidManagerAssignment(
      ctx.trx,
      ctx.orgId,
      change.legal_entity_id,
      change.employee_id,
      change.new_manager_employee_id,
    );
  }

  const hasPay = rowHasPayChange(change);
  const hasAllowances = rowHasAllowanceChanges(change);
  if (hasAllowances) {
    const parsedAllowances = parseStoredAllowanceChanges(change.allowance_changes);
    await assertNoEarlierOverlappingScheduledUpsert(
      ctx.trx,
      ctx.orgId,
      change.employee_id,
      change.id,
      effectiveOn,
      parsedAllowances,
    );
  }

  if (hasAllowances) {
    const { payrollEffectiveMonth } = resolvePayrollEffectiveMonth(effectiveOn);
    await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, change.legal_entity_id, payrollEffectiveMonth);
  }

  let lockedAddendum: {
    id: string;
    effective_on: Date | string;
    status: string;
    esign_status: string | null;
    synced_employment_id: string | null;
  } | null = null;

  if (change.contract_addendum_id !== null) {
    const addendum = await ctx.trx
      .selectFrom('ludy_hr.contract_addendum')
      .select(['id', 'effective_on', 'status', 'esign_status', 'synced_employment_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', change.contract_addendum_id)
      .forUpdate()
      .executeTakeFirst();
    lockedAddendum = addendum ?? null;
  }

  let appliedEmploymentId: string | null = change.applied_employment_id;

  if (lockedAddendum?.synced_employment_id) {
    // Anti-double-sync: verify the synced addendum & employment row match this change's effectiveOn
    // before reusing synced_employment_id.
    const syncedEmp = await ctx.trx
      .selectFrom('ludy_hr.payroll_employment')
      .select(['id', 'effective_from'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', lockedAddendum.synced_employment_id)
      .executeTakeFirst();
    if (
      iso(lockedAddendum.effective_on) !== effectiveOn ||
      !syncedEmp ||
      iso(syncedEmp.effective_from) !== effectiveOn
    ) {
      throw new DomainError(
        'HR_LIFECYCLE_CHANGE_EMPLOYMENT_CONFLICT',
        409,
        'Phụ lục liên kết đã đồng bộ dòng hợp đồng với ngày hiệu lực khác yêu cầu thay đổi này',
      );
    }
    appliedEmploymentId = lockedAddendum.synced_employment_id;
  } else if (hasPay) {
    const { payrollEffectiveMonth } = resolvePayrollEffectiveMonth(effectiveOn);
    await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, change.legal_entity_id, payrollEffectiveMonth);

    const { allRows, baseline } = await loadBaselineEmployment(
      ctx.trx,
      ctx.orgId,
      change.legal_entity_id,
      change.employee_id,
      effectiveOn,
    );

    if (allRows.some((r) => iso(r.effective_from) === effectiveOn)) {
      throw new DomainError(
        'HR_LIFECYCLE_CHANGE_EMPLOYMENT_CONFLICT',
        409,
        'Nhân viên đã có dòng hợp đồng lương hiệu lực cùng ngày với thay đổi này',
      );
    }

    const nextPayBasis: HrJobPayChangePayBasis =
      (change.new_pay_basis as HrJobPayChangePayBasis | null) ?? baseline.pay_basis;
    const nextBaseWage = change.new_base_wage ?? baseline.base_wage;
    const nextHourlyRate = change.new_hourly_rate ?? baseline.hourly_rate;
    const nextPieceRate = change.new_piece_rate ?? baseline.piece_rate;
    const contractEndOn = baseline.contract_end_on !== null ? iso(baseline.contract_end_on) : null;
    let contractAnchorStart: string | undefined;
    if (contractEndOn !== null) {
      const historyUpToBaseline = allRows
        .filter((r) => iso(r.effective_from) <= iso(baseline.effective_from))
        .map((r) => ({
          effectiveFrom: iso(r.effective_from),
          contractType: r.contract_type,
          contractForm: r.contract_form,
          termMonths: r.term_months,
          contractEndOn: r.contract_end_on !== null ? iso(r.contract_end_on) : null,
          fixedTermSequence: r.fixed_term_sequence,
          probationEndOn: r.probation_end_on !== null ? iso(r.probation_end_on) : null,
        }));
      const art20 =
        historyUpToBaseline.length > 0 ? analyzeContractRenewalHistory(historyUpToBaseline) : null;
      contractAnchorStart = art20?.activeContractStartDate ?? iso(baseline.effective_from);
    }

    const preservedProbation = resolvePreservedProbationTerms({
      changeKind: change.change_kind as HrJobPayChangeKind,
      effectiveOn,
      baselinePayBasis: baseline.pay_basis,
      nextPayBasis,
      probationRoleTier: baseline.probation_role_tier,
      probationEndOn: baseline.probation_end_on,
      probationWage: baseline.probation_wage,
    });

    const tenantLocale = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['localization_pack'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const localizationPack: LocalizationPack =
      tenantLocale?.localization_pack === 'global' ? 'global' : 'vn';

    const prepared = prepareEmploymentTerms(
      {
        effectiveFrom: effectiveOn,
        contractType: baseline.contract_type,
        region: baseline.region,
        baseWage: nextBaseWage,
        payFunction: baseline.pay_function,
        payBasis: nextPayBasis,
        ...(nextHourlyRate !== null ? { hourlyRate: nextHourlyRate } : {}),
        ...(nextPieceRate !== null ? { pieceRate: nextPieceRate } : {}),
        ...(baseline.scheduled_hours_per_day !== null
          ? { scheduledHoursPerDay: baseline.scheduled_hours_per_day }
          : {}),
        taxResident: baseline.tax_resident,
        ...(baseline.contract_form !== null ? { contractForm: baseline.contract_form } : {}),
        ...(baseline.term_months !== null ? { termMonths: baseline.term_months } : {}),
        ...(contractEndOn !== null ? { contractEndOn } : {}),
        ...(baseline.fixed_term_sequence !== null ? { fixedTermSequence: baseline.fixed_term_sequence } : {}),
        ...preservedProbation,
      },
      baseline.pay_function,
      {
        ...(contractAnchorStart !== undefined ? { contractAnchorStart } : {}),
        isGlobalPack: isGlobalPack(localizationPack),
      },
    );

    const inserted = await ctx.trx
      .insertInto('ludy_hr.payroll_employment')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: change.legal_entity_id,
        employee_id: change.employee_id,
        ...prepared,
        created_by: callerUserId,
        created_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    appliedEmploymentId = inserted.id;

    if (
      lockedAddendum &&
      lockedAddendum.status === 'issued' &&
      lockedAddendum.esign_status === 'completed' &&
      lockedAddendum.synced_employment_id === null
    ) {
      await ctx.trx
        .updateTable('ludy_hr.contract_addendum')
        .set({
          synced_employment_id: appliedEmploymentId,
          synced_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', lockedAddendum.id)
        .execute();
    }
  } else {
    // Defensive guard for legacy non-pay lifecycle rows whose effective_on precedes the first contract.
    await loadBaselineEmployment(
      ctx.trx,
      ctx.orgId,
      change.legal_entity_id,
      change.employee_id,
      effectiveOn,
    );
  }

  // Apply non-null job profile mutations on payroll_employee, skipping any field already
  // superseded by a newer applied lifecycle change (or newer synced addendum title) in force.
  const wantsTitle = change.new_job_title !== null && change.new_job_title.trim().length > 0;
  const wantsDept = change.new_department_id !== null;
  const wantsLoc = change.new_home_location_id !== null;
  const wantsMgr = change.new_manager_employee_id !== null;

  if (wantsTitle || wantsDept || wantsLoc || wantsMgr) {
    const todayVn = vietnamToday(ctx.now);
    const newerApplied = await ctx.trx
      .selectFrom('ludy_hr.employee_lifecycle_change')
      .select([
        'new_job_title',
        'new_department_id',
        'new_home_location_id',
        'new_manager_employee_id',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', change.employee_id)
      .where('id', '!=', change.id)
      .where('status', '=', 'applied')
      .where('effective_on', '>', effectiveOn)
      .where('effective_on', '<=', todayVn)
      .execute();

    let hasNewerTitle = newerApplied.some(
      (r) => r.new_job_title !== null && r.new_job_title.trim().length > 0,
    );
    if (wantsTitle && !hasNewerTitle) {
      const newerAddendumTitles = await ctx.trx
        .selectFrom('ludy_hr.contract_addendum')
        .select(['new_title'])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', change.employee_id)
        .where('synced_employment_id', 'is not', null)
        .where('new_title', 'is not', null)
        .where('effective_on', '>', effectiveOn)
        .where('effective_on', '<=', todayVn)
        .execute();
      hasNewerTitle = newerAddendumTitles.some(
        (r) => r.new_title !== null && r.new_title.trim().length > 0,
      );
    }
    const hasNewerDept = newerApplied.some((r) => r.new_department_id !== null);
    const hasNewerLoc = newerApplied.some((r) => r.new_home_location_id !== null);
    const hasNewerMgr = newerApplied.some((r) => r.new_manager_employee_id !== null);

    const employeePatch: {
      job_title?: string;
      department_id?: string;
      home_location_id?: string;
      manager_employee_id?: string;
      updated_at: Date;
    } = { updated_at: ctx.now };
    let hasEmployeePatch = false;

    if (wantsTitle && !hasNewerTitle) {
      employeePatch.job_title = change.new_job_title!.trim().slice(0, 160);
      hasEmployeePatch = true;
    }
    if (wantsDept && !hasNewerDept) {
      employeePatch.department_id = change.new_department_id!;
      hasEmployeePatch = true;
    }
    if (wantsLoc && !hasNewerLoc) {
      employeePatch.home_location_id = change.new_home_location_id!;
      hasEmployeePatch = true;
    }
    if (wantsMgr && !hasNewerMgr) {
      employeePatch.manager_employee_id = change.new_manager_employee_id!;
      hasEmployeePatch = true;
    }

    if (hasEmployeePatch) {
      await ctx.trx
        .updateTable('ludy_hr.payroll_employee')
        .set(employeePatch)
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', change.employee_id)
        .execute();
    }
  }

  if (hasAllowances) {
    const locale = await readOrgLocaleAndCurrency(ctx.trx, ctx.orgId);
    await applyAllowanceChangesLocked(ctx, callerUserId, {
      legalEntityId: change.legal_entity_id,
      employeeId: change.employee_id,
      effectiveOn,
      currency: change.currency,
      localizationPack: locale.localizationPack,
      rawAllowanceChanges: change.allowance_changes,
      excludeChangeId: change.id,
    });
    await syncOpenDraftRunsForEmployeeAllowances(ctx, change.legal_entity_id, change.employee_id);
  }

  const updated = await ctx.trx
    .updateTable('ludy_hr.employee_lifecycle_change')
    .set({
      status: 'applied',
      applied_employment_id: appliedEmploymentId,
      applied_by: callerUserId,
      applied_at: ctx.now,
      ...(approveStamp
        ? {
            approved_by: approveStamp.approvedBy,
            approved_at: approveStamp.approvedAt,
            ...(approveStamp.decisionNote !== null ? { decision_note: approveStamp.decisionNote } : {}),
          }
        : {}),
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', change.id)
    .returningAll()
    .executeTakeFirstOrThrow();

  return updated;
}

const changeTarget = (input: { changeId: string }) => ({
  type: 'hr.employee_lifecycle_change',
  id: input.changeId,
});

export const jobPayChangePreview = defineQuery({
  name: 'hr.job_pay_change.preview',
  input: zHrJobPayChangePreviewInput,
  access: MANAGERS,
  sensitive: true,
  target: (input) => ({ type: 'hr.payroll_employee', id: input.employeeId }),
  handler: async (ctx, input): Promise<HrJobPayChangePreviewResult> => {
    userOf(ctx.actor);
    const employee = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'legal_entity_id', 'is_foreign', 'status', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.employeeId)
      .executeTakeFirst();
    if (!employee || employee.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên này');
    }
    await assertLegalEntityAllowed(ctx, employee.legal_entity_id);
    requireActive(employee);

    if (input.newManagerEmployeeId) {
      await assertValidManagerAssignment(
        ctx.trx,
        ctx.orgId,
        employee.legal_entity_id,
        employee.id,
        input.newManagerEmployeeId,
      );
    }

    const { baseline } = await loadBaselineEmployment(
      ctx.trx,
      ctx.orgId,
      employee.legal_entity_id,
      employee.id,
      input.effectiveOn,
    );

    const { preview } = await computePreviewWithCalculations(ctx.trx, ctx.orgId, employee, baseline, input);
    return preview;
  },
});

export const jobPayChangeCreate = defineCommand({
  name: 'hr.job_pay_change.create',
  input: zHrJobPayChangeCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input) => ({ type: 'hr.payroll_employee', id: input.employeeId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_lifecycle_change', [
      'org_id',
      'id',
      'legal_entity_id',
      'employee_id',
      'change_kind',
      'effective_on',
      'status',
      'currency',
      'previous_job_title',
      'new_job_title',
      'previous_department_id',
      'new_department_id',
      'previous_home_location_id',
      'new_home_location_id',
      'previous_manager_employee_id',
      'new_manager_employee_id',
      'previous_pay_basis',
      'new_pay_basis',
      'previous_base_wage',
      'new_base_wage',
      'previous_hourly_rate',
      'new_hourly_rate',
      'previous_piece_rate',
      'new_piece_rate',
      'reason_code',
      'note',
      'contract_addendum_id',
      'review_participant_id',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'contract_addendum', [
      'org_id',
      'id',
      'legal_entity_id',
      'employee_id',
      'employment_id',
      'addendum_number',
      'effective_on',
      'change_summary',
      'previous_pay_rate',
      'new_pay_rate',
      'previous_title',
      'new_title',
      'status',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrJobPayChangeView> => {
    const callerUserId = userOf(ctx.actor);
    // Canonical lock order (deadlock-free across batch & single commands):
    //   1. lockManagerGraph (coarse, per legal entity) if manager changes
    //   2. lockEmployeeErasure (fine, per employee)
    //   3. employee_lifecycle_change FOR UPDATE
    //   4. contract_addendum FOR UPDATE
    // Non-locking pre-read of legal_entity_id before acquiring advisory locks in canonical order
    // (avoids taking a row lock on payroll_employee via loadEmployee before advisory locks).
    const preEmp = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.employeeId)
      .executeTakeFirst();
    if (!preEmp) {
      throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên này');
    }
    await assertLegalEntityAllowed(ctx, preEmp.legal_entity_id);
    if (input.newManagerEmployeeId) {
      await lockManagerGraph(ctx.trx, ctx.orgId, preEmp.legal_entity_id);
    }
    await lockEmployeeErasure(ctx.trx, ctx.orgId, input.employeeId);
    const employee = await loadEmployee(ctx, input.employeeId);
    requireActive(employee);

    const empProfile = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['job_title', 'department_id', 'home_location_id', 'manager_employee_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', employee.id)
      .executeTakeFirstOrThrow();

    if (input.newDepartmentId) {
      await resolveDepartment(ctx, input.newDepartmentId, employee.legal_entity_id);
    }
    if (input.newHomeLocationId) {
      await resolveWorkLocation(ctx.trx, ctx.orgId, input.newHomeLocationId, employee.legal_entity_id);
    }
    if (input.newManagerEmployeeId) {
      await assertValidManagerAssignment(
        ctx.trx,
        ctx.orgId,
        employee.legal_entity_id,
        employee.id,
        input.newManagerEmployeeId,
      );
    }

    const locale = await readOrgLocaleAndCurrency(ctx.trx, ctx.orgId);
    const currency = locale.baseCurrency;
    const minorUnits = payrollCurrencyMinorUnits(currency);

    assertCurrencyPrecision(input.newBaseWage, currency, 'Lương cơ bản mới');
    assertCurrencyPrecision(input.newHourlyRate, currency, 'Đơn giá giờ mới');
    assertCurrencyPrecision(input.newPieceRate, currency, 'Đơn giá sản phẩm mới');

    const { baseline } = await loadBaselineEmployment(
      ctx.trx,
      ctx.orgId,
      employee.legal_entity_id,
      employee.id,
      input.effectiveOn,
    );

    const hasAnyChange =
      (input.newJobTitle !== undefined && input.newJobTitle !== null && input.newJobTitle !== empProfile.job_title) ||
      (input.newDepartmentId !== undefined && input.newDepartmentId !== null && input.newDepartmentId !== empProfile.department_id) ||
      (input.newHomeLocationId !== undefined && input.newHomeLocationId !== null && input.newHomeLocationId !== empProfile.home_location_id) ||
      (input.newManagerEmployeeId !== undefined && input.newManagerEmployeeId !== null && input.newManagerEmployeeId !== empProfile.manager_employee_id) ||
      (input.newPayBasis !== undefined && input.newPayBasis !== null && input.newPayBasis !== baseline.pay_basis) ||
      (input.newBaseWage !== undefined && input.newBaseWage !== null && !moneyEqualNullable(input.newBaseWage, baseline.base_wage)) ||
      (input.newHourlyRate !== undefined && input.newHourlyRate !== null && !moneyEqualNullable(input.newHourlyRate, baseline.hourly_rate)) ||
      (input.newPieceRate !== undefined && input.newPieceRate !== null && !moneyEqualNullable(input.newPieceRate, baseline.piece_rate));

    if (!hasAnyChange) {
      throw new DomainError(
        'HR_LIFECYCLE_CHANGE_NO_DELTA',
        422,
        'Yêu cầu thay đổi phải có ít nhất một trường công việc hoặc lương thay đổi so với hiện tại',
      );
    }

    const effectivePayBasis = input.newPayBasis ?? baseline.pay_basis;
    const effectiveBaseWage = input.newBaseWage ?? baseline.base_wage;
    const effectiveHourlyRate = input.newHourlyRate ?? baseline.hourly_rate;
    const effectivePieceRate = input.newPieceRate ?? baseline.piece_rate;
    assertPositiveBasisRate(effectivePayBasis, effectiveHourlyRate, effectivePieceRate);

    const payChanged = hasPayDiff({
      previousPayBasis: baseline.pay_basis,
      newPayBasis: effectivePayBasis,
      previousBaseWage: baseline.base_wage,
      newBaseWage: effectiveBaseWage,
      previousHourlyRate: baseline.hourly_rate,
      newHourlyRate: effectiveHourlyRate,
      previousPieceRate: baseline.piece_rate,
      newPieceRate: effectivePieceRate,
    });
    if (payChanged) {
      resolvePreservedProbationTerms({
        changeKind: input.changeKind,
        effectiveOn: input.effectiveOn,
        baselinePayBasis: baseline.pay_basis,
        nextPayBasis: effectivePayBasis,
        probationRoleTier: baseline.probation_role_tier,
        probationEndOn: baseline.probation_end_on,
        probationWage: baseline.probation_wage,
      });
    }
    const baseWageChanged =
      input.newBaseWage !== undefined &&
      input.newBaseWage !== null &&
      !moneyEqualNullable(input.newBaseWage, baseline.base_wage);
    const nonMonthlyRateChanged =
      (input.newHourlyRate !== undefined &&
        input.newHourlyRate !== null &&
        !moneyEqualNullable(input.newHourlyRate, baseline.hourly_rate)) ||
      (input.newPieceRate !== undefined &&
        input.newPieceRate !== null &&
        !moneyEqualNullable(input.newPieceRate, baseline.piece_rate));
    const canStatePayInAddendum =
      !payChanged ||
      (locale.localizationPack === 'vn' &&
        currency.trim().toUpperCase() === 'VND' &&
        baseline.pay_basis === 'monthly' &&
        effectivePayBasis === 'monthly' &&
        !nonMonthlyRateChanged &&
        baseWageChanged);

    let contractAddendumId: string | null = null;
    if (input.createAddendumDraft === true) {
      if (!canStatePayInAddendum) {
        throw new DomainError(
          'HR_ADDENDUM_UNSUPPORTED_PAY_BASIS_OR_CURRENCY',
          422,
          'Phụ lục hợp đồng tự động chỉ hỗ trợ điều chỉnh lương tháng bằng VND theo chuẩn Việt Nam',
        );
      }
      const addendumId = randomUUID();
      const addendumNumber =
        input.addendumNumber ??
        `PL-${input.effectiveOn.replaceAll('-', '')}-${addendumId.slice(0, 6).toUpperCase()}`;
      const changeSummary =
        input.addendumSummary ??
        `Job and pay change (${input.changeKind}) effective ${input.effectiveOn}`;

      const insertedAddendum = await ctx.trx
        .insertInto('ludy_hr.contract_addendum')
        .values({
          org_id: ctx.orgId,
          id: addendumId,
          legal_entity_id: employee.legal_entity_id,
          employee_id: employee.id,
          employment_id: baseline.id,
          addendum_number: addendumNumber,
          effective_on: input.effectiveOn,
          change_summary: changeSummary,
          previous_pay_rate: payChanged ? normalizeAddendumPayRate(baseline.base_wage) : null,
          new_pay_rate: payChanged ? normalizeAddendumPayRate(input.newBaseWage) : null,
          previous_title: input.newJobTitle ? empProfile.job_title : null,
          new_title: input.newJobTitle ?? null,
          status: 'draft',
          created_by: callerUserId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      contractAddendumId = insertedAddendum.id;
    }

    const changeId = randomUUID();
    const inserted = await ctx.trx
      .insertInto('ludy_hr.employee_lifecycle_change')
      .values({
        org_id: ctx.orgId,
        id: changeId,
        legal_entity_id: employee.legal_entity_id,
        employee_id: employee.id,
        change_kind: input.changeKind,
        effective_on: input.effectiveOn,
        status: 'pending_approval',
        currency,
        previous_job_title: empProfile.job_title,
        new_job_title: input.newJobTitle ?? null,
        previous_department_id: empProfile.department_id,
        new_department_id: input.newDepartmentId ?? null,
        previous_home_location_id: empProfile.home_location_id,
        new_home_location_id: input.newHomeLocationId ?? null,
        previous_manager_employee_id: empProfile.manager_employee_id,
        new_manager_employee_id: input.newManagerEmployeeId ?? null,
        previous_pay_basis: baseline.pay_basis,
        new_pay_basis: input.newPayBasis ?? null,
        previous_base_wage: normalizeDecimalNullable(baseline.base_wage, minorUnits),
        new_base_wage: normalizeDecimalNullable(input.newBaseWage, minorUnits),
        previous_hourly_rate: normalizeDecimalNullable(baseline.hourly_rate, minorUnits),
        new_hourly_rate: normalizeDecimalNullable(input.newHourlyRate, minorUnits),
        previous_piece_rate: normalizeDecimalNullable(baseline.piece_rate, minorUnits),
        new_piece_rate: normalizeDecimalNullable(input.newPieceRate, minorUnits),
        reason_code: input.reasonCode ?? null,
        note: input.note ?? null,
        contract_addendum_id: contractAddendumId,
        review_participant_id: null,
        created_by: callerUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({
      changeId: inserted.id,
      employeeId: employee.id,
      legalEntityId: employee.legal_entity_id,
      changeKind: input.changeKind,
      effectiveOn: input.effectiveOn,
      status: inserted.status,
      hasPayChange: rowHasPayChange(inserted),
      createdAddendumDraft: contractAddendumId !== null,
      ...(contractAddendumId !== null ? { contractAddendumId } : {}),
      ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}),
    });

    return mapLifecycleChangeView(inserted);
  },
});

async function assertNoEarlierOverlappingScheduledUpsert(
  trx: Trx,
  orgId: string,
  employeeId: string,
  excludeChangeId: string,
  effectiveOn: string,
  items: readonly HrPerformanceCompAllowanceChange[],
): Promise<void> {
  const upserts = items.filter(
    (i): i is Extract<HrPerformanceCompAllowanceChange, { op: 'upsert' }> =>
      i.op === 'upsert' && i.code !== 'other',
  );
  if (upserts.length === 0) return;
  const scheduledRows = await trx
    .selectFrom('ludy_hr.employee_lifecycle_change')
    .select(['id', 'effective_on', 'allowance_changes'])
    .where('org_id', '=', orgId)
    .where('employee_id', '=', employeeId)
    .where('id', '!=', excludeChangeId)
    .where('status', '=', 'scheduled')
    .where('allowance_changes', 'is not', null)
    .execute();
  const itemBoundary = `${resolvePayrollEffectiveMonth(effectiveOn).payrollEffectiveMonth}-01`;
  for (const row of scheduledRows) {
    const parsedOther = zHrPerformanceCompAllowanceChangeList.safeParse(row.allowance_changes);
    if (!parsedOther.success) continue;
    const rowBoundary = `${resolvePayrollEffectiveMonth(iso(row.effective_on)).payrollEffectiveMonth}-01`;
    for (const item of upserts) {
      const itemEffFrom = item.effectiveFrom ?? itemBoundary;
      const itemEffTo = item.effectiveTo ?? null;
      for (const other of parsedOther.data) {
        if (other.op !== 'upsert' || other.code !== item.code) continue;
        const otherEffFrom = other.effectiveFrom ?? rowBoundary;
        const otherEffTo = other.effectiveTo ?? null;
        if (otherEffFrom < itemEffFrom && dateRangesOverlap(otherEffFrom, otherEffTo, itemEffFrom, itemEffTo)) {
          throw new DomainError(
            'HR_ALLOWANCE_SCHEDULED_CONFLICT',
            409,
            'Đã có yêu cầu thay đổi đã lên lịch khác tác động cùng khoản phụ cấp định kỳ này; hãy đợi áp dụng hoặc hủy yêu cầu trước',
          );
        }
      }
    }
  }
}

async function assertNoConflictingScheduledAllowanceChanges(
  trx: Trx,
  orgId: string,
  employeeId: string,
  excludeChangeId: string,
  effectiveOn: string,
  items: readonly HrPerformanceCompAllowanceChange[],
): Promise<void> {
  if (items.length === 0) return;
  const scheduledRows = await trx
    .selectFrom('ludy_hr.employee_lifecycle_change')
    .select(['id', 'effective_on', 'allowance_changes'])
    .where('org_id', '=', orgId)
    .where('employee_id', '=', employeeId)
    .where('id', '!=', excludeChangeId)
    .where('status', '=', 'scheduled')
    .where('allowance_changes', 'is not', null)
    .execute();

  const itemBoundary = `${resolvePayrollEffectiveMonth(effectiveOn).payrollEffectiveMonth}-01`;
  const conflictErr = () =>
    new DomainError(
      'HR_ALLOWANCE_SCHEDULED_CONFLICT',
      409,
      'Đã có yêu cầu thay đổi đã lên lịch khác tác động cùng khoản phụ cấp định kỳ này; hãy đợi áp dụng hoặc hủy yêu cầu trước',
    );

  for (const row of scheduledRows) {
    const parsedOther = zHrPerformanceCompAllowanceChangeList.safeParse(row.allowance_changes);
    if (!parsedOther.success) continue;
    const rowBoundary = `${resolvePayrollEffectiveMonth(iso(row.effective_on)).payrollEffectiveMonth}-01`;
    for (const item of items) {
      const itemAllowanceId = normalizeAllowanceId(item.allowanceId);
      for (const other of parsedOther.data) {
        const otherAllowanceId = normalizeAllowanceId(other.allowanceId);
        const sameAllowanceId =
          itemAllowanceId !== null &&
          otherAllowanceId !== null &&
          itemAllowanceId === otherAllowanceId;
        const involvesDeactivate = item.op === 'deactivate' || other.op === 'deactivate';
        if (sameAllowanceId && (item.code === 'other' || involvesDeactivate)) {
          throw conflictErr();
        }
        if (item.code === other.code && item.code !== 'other' && involvesDeactivate && item.op !== other.op) {
          throw conflictErr();
        }
        if (
          item.code === other.code &&
          ((item.op === 'deactivate' && itemAllowanceId === null) ||
            (other.op === 'deactivate' && otherAllowanceId === null))
        ) {
          throw conflictErr();
        }
        if (item.code === other.code && item.code !== 'other' && item.op === 'upsert' && other.op === 'upsert') {
          const itemEffFrom = item.effectiveFrom ?? itemBoundary;
          const otherEffFrom = other.effectiveFrom ?? rowBoundary;
          const [earlier, later] =
            otherEffFrom <= itemEffFrom
              ? [
                  { effFrom: otherEffFrom, effTo: other.effectiveTo ?? null },
                  { effFrom: itemEffFrom, effTo: item.effectiveTo ?? null },
                ]
              : [
                  { effFrom: itemEffFrom, effTo: item.effectiveTo ?? null },
                  { effFrom: otherEffFrom, effTo: other.effectiveTo ?? null },
                ];
          const sameMonth = earlier.effFrom.slice(0, 7) === later.effFrom.slice(0, 7);
          const tempOverwrite =
            later.effTo !== null && (earlier.effTo === null || earlier.effTo > later.effTo);
          const endsBeforeLater =
            sameAllowanceId && earlier.effTo !== null && earlier.effTo < later.effFrom;
          if (sameMonth || tempOverwrite || endsBeforeLater) {
            throw conflictErr();
          }
        }
      }
    }
  }
}

export const jobPayChangeApprove = defineCommand({
  name: 'hr.job_pay_change.approve',
  input: zHrJobPayChangeApproveInput,
  risk: 'R3',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: changeTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_lifecycle_change', [
      'status',
      'decision_note',
      'applied_employment_id',
      'approved_by',
      'approved_at',
      'applied_by',
      'applied_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employment', EMPLOYMENT_COLUMNS),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employee', [
      'job_title',
      'department_id',
      'home_location_id',
      'manager_employee_id',
      'advance_terms_snapshot',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'contract_addendum', [
      'synced_employment_id',
      'synced_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'recurring_allowance', [
      'org_id',
      'legal_entity_id',
      'employee_id',
      'code',
      'label',
      'amount',
      'tax_exempt_amount',
      'named_in_contract',
      'calc_basis',
      'prorate_cap_days',
      'active',
      'effective_from',
      'effective_to',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'kpi_commission_entry', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_line', [...LINE_UPDATE_COLUMNS]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_run', ['updated_at']),
  ],
  handler: async (ctx, input): Promise<HrJobPayChangeView> => {
    const callerUserId = userOf(ctx.actor);
    if (ctx.actor.type !== 'user' || !hasFreshMfa(ctx.actor)) {
      throw new DomainError(
        'STEP_UP_REQUIRED',
        403,
        'Phê duyệt thay đổi công việc hoặc lương cần xác thực hai lớp (MFA) trong vòng 5 phút gần nhất',
      );
    }
    const role = requireStage6bRole(ctx.role);

    const preRead = await ctx.trx
      .selectFrom('ludy_hr.employee_lifecycle_change')
      .select([
        'id',
        'employee_id',
        'legal_entity_id',
        'new_manager_employee_id',
        'effective_on',
        'allowance_changes',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.changeId)
      .executeTakeFirst();
    if (!preRead) throw changeNotFound();
    await assertLegalEntityAllowed(ctx, preRead.legal_entity_id);
    // Canonical lock order matching kpiCommissionApprove: all open draft + effective payroll runs -> manager graph -> employee erasure.
    if (rowHasAllowanceChanges(preRead)) {
      const { payrollEffectiveMonth } = resolvePayrollEffectiveMonth(iso(preRead.effective_on));
      await lockOpenDraftRunsForEntities(ctx.trx, ctx.orgId, [preRead.legal_entity_id], [
        { legalEntityId: preRead.legal_entity_id, month: payrollEffectiveMonth },
      ]);
    }
    if (preRead.new_manager_employee_id !== null) {
      await lockManagerGraph(ctx.trx, ctx.orgId, preRead.legal_entity_id);
    }
    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);

    const locked = await ctx.trx
      .selectFrom('ludy_hr.employee_lifecycle_change')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.changeId)
      .forUpdate()
      .executeTakeFirst();
    if (!locked) throw changeNotFound();

    if (locked.status !== 'pending_approval') {
      throw new DomainError(
        'HR_LIFECYCLE_CHANGE_NOT_PENDING',
        409,
        'Chỉ phê duyệt được yêu cầu đang chờ duyệt',
      );
    }

    await assertStage6bNotSelfApprover(
      ctx.trx,
      ctx.orgId,
      callerUserId,
      role,
      locked.employee_id,
      locked.created_by,
      true,
    );

    const effectiveOn = iso(locked.effective_on);
    const hasPay = rowHasPayChange(locked);
    const hasAllowances = rowHasAllowanceChanges(locked);
    if (hasPay || hasAllowances) {
      const { payrollEffectiveMonth } = resolvePayrollEffectiveMonth(effectiveOn);
      await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, locked.legal_entity_id, payrollEffectiveMonth);
    }

    const todayVn = vietnamToday(ctx.now);
    let updated: RawLifecycleChangeRow;
    if (hasAllowances) {
      const locale = await readOrgLocaleAndCurrency(ctx.trx, ctx.orgId);
      const parsed = parseStoredAllowanceChanges(locked.allowance_changes);
      const validated = await validateAllowanceChangesForOrg(
        ctx.trx,
        ctx.orgId,
        locked.legal_entity_id,
        locked.employee_id,
        effectiveOn,
        locked.currency,
        locale.localizationPack,
        parsed,
      );
      await assertNoConflictingScheduledAllowanceChanges(
        ctx.trx,
        ctx.orgId,
        locked.employee_id,
        locked.id,
        effectiveOn,
        validated,
      );
    }
    if (effectiveOn <= todayVn) {
      updated = await applyLifecycleChangeLocked(ctx, callerUserId, locked, {
        approvedBy: callerUserId,
        approvedAt: ctx.now,
        decisionNote: input.decisionNote ?? null,
      });
    } else {
      await loadBaselineEmployment(
        ctx.trx,
        ctx.orgId,
        locked.legal_entity_id,
        locked.employee_id,
        effectiveOn,
      );
      if (locked.new_manager_employee_id !== null) {
        await assertValidManagerAssignment(
          ctx.trx,
          ctx.orgId,
          locked.legal_entity_id,
          locked.employee_id,
          locked.new_manager_employee_id,
        );
      }
      updated = await ctx.trx
        .updateTable('ludy_hr.employee_lifecycle_change')
        .set({
          status: 'scheduled',
          approved_by: callerUserId,
          approved_at: ctx.now,
          ...(input.decisionNote !== undefined ? { decision_note: input.decisionNote } : {}),
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', locked.id)
        .returningAll()
        .executeTakeFirstOrThrow();
    }

    const count = (raw: unknown): number => (Array.isArray(raw) ? raw.length : 0);
    const allowanceChangeCount = count(updated.allowance_changes);
    ctx.audit({
      changeId: updated.id,
      employeeId: updated.employee_id,
      legalEntityId: updated.legal_entity_id,
      changeKind: updated.change_kind,
      effectiveOn,
      status: updated.status,
      hasPayChange: hasPay,
      hasAllowanceChanges: hasAllowances,
      allowanceChangeCount,
      ...(updated.applied_employment_id !== null ? { appliedEmploymentId: updated.applied_employment_id } : {}),
    });

    return mapLifecycleChangeView(updated);
  },
});

export const jobPayChangeReject = defineCommand({
  name: 'hr.job_pay_change.reject',
  input: zHrJobPayChangeRejectInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: changeTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_lifecycle_change', [
      'status',
      'decision_note',
      'rejected_by',
      'rejected_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrJobPayChangeView> => {
    const callerUserId = userOf(ctx.actor);

    const preRead = await ctx.trx
      .selectFrom('ludy_hr.employee_lifecycle_change')
      .select(['id', 'employee_id', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.changeId)
      .executeTakeFirst();
    if (!preRead) throw changeNotFound();
    await assertLegalEntityAllowed(ctx, preRead.legal_entity_id);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);

    const locked = await ctx.trx
      .selectFrom('ludy_hr.employee_lifecycle_change')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.changeId)
      .forUpdate()
      .executeTakeFirst();
    if (!locked) throw changeNotFound();

    if (locked.status !== 'pending_approval') {
      throw new DomainError(
        'HR_LIFECYCLE_CHANGE_NOT_PENDING',
        409,
        'Chỉ từ chối được yêu cầu đang chờ duyệt',
      );
    }

    const updated = await ctx.trx
      .updateTable('ludy_hr.employee_lifecycle_change')
      .set({
        status: 'rejected',
        decision_note: input.decisionNote,
        rejected_by: callerUserId,
        rejected_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', locked.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({
      changeId: updated.id,
      employeeId: updated.employee_id,
      legalEntityId: updated.legal_entity_id,
      changeKind: updated.change_kind,
      effectiveOn: iso(updated.effective_on),
      status: updated.status,
    });

    return mapLifecycleChangeView(updated);
  },
});

export const jobPayChangeCancel = defineCommand({
  name: 'hr.job_pay_change.cancel',
  input: zHrJobPayChangeCancelInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: changeTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_lifecycle_change', [
      'status',
      'decision_note',
      'cancelled_by',
      'cancelled_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrJobPayChangeView> => {
    const callerUserId = userOf(ctx.actor);

    const preRead = await ctx.trx
      .selectFrom('ludy_hr.employee_lifecycle_change')
      .select(['id', 'employee_id', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.changeId)
      .executeTakeFirst();
    if (!preRead) throw changeNotFound();
    await assertLegalEntityAllowed(ctx, preRead.legal_entity_id);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);

    const locked = await ctx.trx
      .selectFrom('ludy_hr.employee_lifecycle_change')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.changeId)
      .forUpdate()
      .executeTakeFirst();
    if (!locked) throw changeNotFound();

    if (locked.status !== 'pending_approval' && locked.status !== 'scheduled') {
      throw new DomainError(
        'HR_LIFECYCLE_CHANGE_TERMINAL',
        409,
        'Không thể hủy yêu cầu đã áp dụng, đã hủy hoặc đã từ chối',
      );
    }

    // Block cancelling a scheduled change whose linked contract addendum already synced
    // payroll_employment (e.g., future-dated raise + title change synced early via eSign).
    if (locked.applied_employment_id !== null) {
      throw new DomainError(
        'HR_LIFECYCLE_CHANGE_ADDENDUM_SYNCED',
        409,
        'Không thể hủy yêu cầu vì phụ lục liên kết đã đồng bộ điều khoản lương vào hợp đồng',
      );
    }
    if (locked.contract_addendum_id !== null) {
      const linkedAddendum = await ctx.trx
        .selectFrom('ludy_hr.contract_addendum')
        .select(['id', 'status', 'esign_status', 'synced_employment_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', locked.contract_addendum_id)
        .forUpdate()
        .executeTakeFirst();
      const lockedHasPay = rowHasPayChange(locked);
      if (
        linkedAddendum &&
        (linkedAddendum.synced_employment_id !== null ||
          (!lockedHasPay &&
            locked.status === 'scheduled' &&
            linkedAddendum.status !== 'voided' &&
            linkedAddendum.esign_status === 'completed'))
      ) {
        throw new DomainError(
          'HR_LIFECYCLE_CHANGE_ADDENDUM_SYNCED',
          409,
          'Không thể hủy yêu cầu vì phụ lục liên kết đã ký hoàn tất hoặc đã đồng bộ điều khoản lương vào hợp đồng',
        );
      }
    }

    const updated = await ctx.trx
      .updateTable('ludy_hr.employee_lifecycle_change')
      .set({
        status: 'cancelled',
        ...(input.decisionNote !== undefined ? { decision_note: input.decisionNote } : {}),
        cancelled_by: callerUserId,
        cancelled_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', locked.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({
      changeId: updated.id,
      employeeId: updated.employee_id,
      legalEntityId: updated.legal_entity_id,
      changeKind: updated.change_kind,
      effectiveOn: iso(updated.effective_on),
      status: updated.status,
    });

    return mapLifecycleChangeView(updated);
  },
});

export const jobPayChangeApplyDue = defineCommand({
  name: 'hr.job_pay_change.apply_due',
  input: zHrJobPayChangeApplyDueInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_lifecycle_change', [
      'status',
      'applied_employment_id',
      'applied_by',
      'applied_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employment', EMPLOYMENT_COLUMNS),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employee', [
      'job_title',
      'department_id',
      'home_location_id',
      'manager_employee_id',
      'advance_terms_snapshot',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'contract_addendum', [
      'synced_employment_id',
      'synced_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'recurring_allowance', [
      'org_id',
      'legal_entity_id',
      'employee_id',
      'code',
      'label',
      'amount',
      'tax_exempt_amount',
      'named_in_contract',
      'calc_basis',
      'prorate_cap_days',
      'active',
      'effective_from',
      'effective_to',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'kpi_commission_entry', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_line', [...LINE_UPDATE_COLUMNS]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_run', ['updated_at']),
  ],
  handler: async (ctx, input): Promise<HrJobPayChangeApplyDueResult> => {
    const callerUserId = userOf(ctx.actor);
    const todayVn = vietnamToday(ctx.now);
    const asOfDate = input.asOfDate ?? todayVn;
    if (asOfDate > todayVn) {
      throw new DomainError(
        'HR_LIFECYCLE_CHANGE_FUTURE_AS_OF_DATE',
        400,
        'Ngày áp dụng không thể lớn hơn ngày hiện tại theo giờ Việt Nam',
      );
    }

    if (input.legalEntityId !== undefined) {
      await assertLegalEntityAllowed(ctx, input.legalEntityId);
    }
    if (input.changeId !== undefined) {
      const target = await ctx.trx
        .selectFrom('ludy_hr.employee_lifecycle_change')
        .select(['id', 'legal_entity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.changeId)
        .executeTakeFirst();
      if (!target) throw changeNotFound();
      await assertLegalEntityAllowed(ctx, target.legal_entity_id);
    }
    if (input.employeeId !== undefined) {
      const emp = await ctx.trx
        .selectFrom('ludy_hr.payroll_employee')
        .select(['id', 'legal_entity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.employeeId)
        .executeTakeFirst();
      if (!emp) throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên này');
      await assertLegalEntityAllowed(ctx, emp.legal_entity_id);
    }

    let q = ctx.trx
      .selectFrom('ludy_hr.employee_lifecycle_change as c')
      .innerJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'c.org_id').onRef('e.id', '=', 'c.employee_id'),
      )
      .select([
        'c.id',
        'c.employee_id',
        'c.legal_entity_id',
        'c.new_manager_employee_id',
        'c.effective_on',
        'c.allowance_changes',
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.status', '=', 'scheduled')
      .where('c.effective_on', '<=', asOfDate)
      .where('e.erased_at', 'is', null)
      .where(legalEntityScopeSql('c.legal_entity_id'));

    if (input.changeId !== undefined) q = q.where('c.id', '=', input.changeId);
    if (input.employeeId !== undefined) q = q.where('c.employee_id', '=', input.employeeId);
    if (input.legalEntityId !== undefined) q = q.where('c.legal_entity_id', '=', input.legalEntityId);

    const candidates = await q
      .orderBy('c.effective_on', 'asc')
      .orderBy('c.created_at', 'asc')
      .limit(CHANGE_APPLY_DUE_LIMIT)
      .execute();

    let checkedCount = 0;
    let appliedCount = 0;
    let skippedConflictCount = 0;
    const items: HrJobPayChangeApplyDueItem[] = [];
    const singleTargeted = input.changeId !== undefined;

    // Canonical lock order matching kpiCommissionApprove: all open draft + effective payroll runs -> manager graph locks -> erasure locks.
    const allowanceCandidates = candidates.filter((c) => rowHasAllowanceChanges(c));
    if (allowanceCandidates.length > 0) {
      await lockOpenDraftRunsForEntities(
        ctx.trx,
        ctx.orgId,
        allowanceCandidates.map((c) => c.legal_entity_id),
        allowanceCandidates.map((c) => ({
          legalEntityId: c.legal_entity_id,
          month: resolvePayrollEffectiveMonth(iso(c.effective_on)).payrollEffectiveMonth,
        })),
      );
    }
    const managerLockEntities = Array.from(
      new Set(
        candidates
          .filter((c) => c.new_manager_employee_id !== null)
          .map((c) => c.legal_entity_id),
      ),
    ).sort();
    for (const entityId of managerLockEntities) {
      await lockManagerGraph(ctx.trx, ctx.orgId, entityId);
    }

    for (const candidate of candidates) {
      await lockEmployeeErasure(ctx.trx, ctx.orgId, candidate.employee_id);

      const locked = await ctx.trx
        .selectFrom('ludy_hr.employee_lifecycle_change')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', candidate.id)
        .forUpdate()
        .executeTakeFirst();

      if (!locked || locked.status !== 'scheduled' || iso(locked.effective_on) > asOfDate) {
        continue;
      }

      checkedCount += 1;
      const effectiveOn = iso(locked.effective_on);

      await sql`SAVEPOINT s43_apply_due_item`.execute(ctx.trx);
      try {
        const applied = await applyLifecycleChangeLocked(ctx, callerUserId, locked, null);
        await sql`RELEASE SAVEPOINT s43_apply_due_item`.execute(ctx.trx);
        appliedCount += 1;
        items.push({
          changeId: applied.id,
          employeeId: applied.employee_id,
          effectiveOn,
          outcome: 'applied',
          appliedEmploymentId: applied.applied_employment_id,
          errorCode: null,
          errorMessage: null,
        });
      } catch (err) {
        await sql`ROLLBACK TO SAVEPOINT s43_apply_due_item`.execute(ctx.trx);
        await sql`RELEASE SAVEPOINT s43_apply_due_item`.execute(ctx.trx);
        if (!(err instanceof DomainError)) throw err;
        if (singleTargeted) throw err;
        skippedConflictCount += 1;
        items.push({
          changeId: locked.id,
          employeeId: locked.employee_id,
          effectiveOn,
          outcome: 'skipped_conflict',
          appliedEmploymentId: null,
          errorCode: err.code,
          errorMessage: err.message,
        });
      }
    }

    ctx.audit({
      asOfDate,
      checkedCount,
      appliedCount,
      skippedConflictCount,
      ...(input.changeId !== undefined ? { changeId: input.changeId } : {}),
      ...(input.employeeId !== undefined ? { employeeId: input.employeeId } : {}),
      ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
    });

    return {
      asOfDate,
      checkedCount,
      appliedCount,
      skippedConflictCount,
      items,
    };
  },
});

export const jobPayChangeList = defineQuery({
  name: 'hr.job_pay_change.list',
  input: zHrJobPayChangeListInput,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrJobPayChangeListResult> => {
    userOf(ctx.actor);
    if (input.legalEntityId !== undefined) {
      await assertLegalEntityAllowed(ctx, input.legalEntityId);
    }

    let q = ctx.trx
      .selectFrom('ludy_hr.employee_lifecycle_change')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where(legalEntityScopeSql('legal_entity_id'));

    if (input.employeeId !== undefined) q = q.where('employee_id', '=', input.employeeId);
    if (input.legalEntityId !== undefined) q = q.where('legal_entity_id', '=', input.legalEntityId);
    if (input.status !== undefined) q = q.where('status', '=', input.status);

    const rows = await q
      .orderBy('effective_on', 'desc')
      .orderBy('created_at', 'desc')
      .limit(input.limit ?? CHANGE_LIST_DEFAULT_LIMIT)
      .execute();

    return {
      items: rows.map(mapLifecycleChangeView),
    };
  },
});

type HierarchyIssue = 'none' | 'self' | 'cycle' | 'ended' | 'cross_entity';

/** What Ly's checks and brief read about one change: aliases, dates, decimals and closed codes, and beside it the terms no model may see. */
export interface HrJobPayChangeBriefSourceData {
  changeId: string | null;
  lang: 'vi' | 'en';
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  source: {
    localizationPack: LocalizationPack;
    currency: string;
    changeKind: HrJobPayChangeKind;
    status: 'draft' | 'pending_approval' | 'scheduled';
    employeeAlias: string;
    previousDepartmentAlias: string | null;
    newDepartmentAlias: string | null;
    previousLocationAlias: string | null;
    newLocationAlias: string | null;
    newManagerAlias: string | null;
    titleChanged: boolean;
    effectiveOn: string;
    payrollEffectiveMonth: string;
    isMidMonth: boolean;
    midMonthProRataDelta: string;
    hasPayChange: boolean;
    previousPayBasis: HrJobPayChangePayBasis;
    newPayBasis: HrJobPayChangePayBasis;
    grossBefore: string;
    grossAfter: string;
    netBefore: string;
    netAfter: string;
    employerCostBefore: string;
    employerCostAfter: string;
    payDeltaPct: string | null;
    statutory: {
      minimumWage: { actual: string; floor: string } | null;
      socialCeiling: { insurableBefore: string; insurableAfter: string; ceiling: string } | null;
      unemploymentCeiling: { insurableBefore: string; insurableAfter: string; ceiling: string } | null;
    } | null;
    lockedPayrollMonths: string[];
    duplicateEffectiveDate: boolean;
    activeProbation: boolean;
    contractEndsBeforeEffective: boolean;
    hierarchyIssue: HierarchyIssue;
  };
  forbiddenTerms: string[];
}

// The guard of create/approve/apply, read as a finding: the brief names the problem instead of refusing the ask.
async function hierarchyIssueOf(
  trx: Trx,
  orgId: string,
  legalEntityId: string,
  employeeId: string,
  newManagerEmployeeId: string,
  isSaved: boolean,
): Promise<HierarchyIssue> {
  try {
    await assertValidManagerAssignment(trx, orgId, legalEntityId, employeeId, newManagerEmployeeId);
    return 'none';
  } catch (error: unknown) {
    if (!(error instanceof DomainError)) throw error;
    if (error.code === 'HR_MANAGER_CYCLE_DETECTED') return newManagerEmployeeId === employeeId ? 'self' : 'cycle';
    if (error.code === 'HR_MANAGER_CROSS_ENTITY') return 'cross_entity';
    if (error.code === 'HR_MANAGER_NOT_ACTIVE') return 'ended';
    // A manager valid when the change was saved and erased since is a manager who left; on a draft the id is a wrong one.
    if (isSaved && error.code === 'HR_MANAGER_NOT_FOUND') return 'ended';
    throw error;
  }
}

function statutoryFigures(
  beforeCalc: PayrollCalculation,
  afterCalc: PayrollCalculation,
  previousPayBasis: HrJobPayChangePayBasis,
  newPayBasis: HrJobPayChangePayBasis,
): NonNullable<HrJobPayChangeBriefSourceData['source']['statutory']> {
  // Piece-rate pay is calculated for one piece here: it is no month of pay to hold against a monthly floor or ceiling.
  const min = newPayBasis === 'piece_rate' ? undefined : afterCalc.checks.find((c) => c.id === 'minimum_wage');
  const ceiling = (base: 'social' | 'unemployment') => {
    if (previousPayBasis === 'piece_rate' || newPayBasis === 'piece_rate') return null;
    // A fund the employee does not pay into has no bound here: uninsured, or a foreigner outside BHTN.
    const bound = afterCalc.breakdown.insurance.bounds.find((b) => b.base === base);
    return bound === undefined
      ? null
      : {
          insurableBefore: beforeCalc.breakdown.insurance.insurablePay,
          insurableAfter: afterCalc.breakdown.insurance.insurablePay,
          ceiling: bound.cap,
        };
  };
  return {
    minimumWage: min === undefined ? null : { actual: min.actual, floor: min.limit },
    socialCeiling: ceiling('social'),
    unemploymentCeiling: ceiling('unemployment'),
  };
}

export const jobPayChangeBriefRead = defineQuery({
  name: 'hr.job_pay_change.brief_read',
  input: zHrJobPayChangeBriefAsk,
  access: MANAGERS,
  sensitive: true,
  target: (input) =>
    input.changeId !== undefined
      ? { type: 'hr.employee_lifecycle_change', id: input.changeId }
      : input.draft !== undefined
        ? { type: 'hr.payroll_employee', id: input.draft.employeeId }
        : null,
  handler: async (ctx, input): Promise<HrJobPayChangeBriefSourceData> => {
    userOf(ctx.actor);

    const saved =
      input.changeId === undefined
        ? null
        : await ctx.trx
            .selectFrom('ludy_hr.employee_lifecycle_change')
            .selectAll()
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', input.changeId)
            .executeTakeFirst();
    if (saved === undefined) throw changeNotFound();
    if (saved !== null) {
      await assertLegalEntityAllowed(ctx, saved.legal_entity_id);
      if (saved.status !== 'pending_approval' && saved.status !== 'scheduled') {
        throw new DomainError(
          'HR_LIFECYCLE_CHANGE_CLOSED',
          409,
          'Yêu cầu này đã áp dụng, đã hủy hoặc đã từ chối nên không còn gì để rà soát',
        );
      }
    }

    // A null is "leave as is" on a saved change, so it is one on a draft too: the checks read what would be applied.
    const change =
      saved !== null
        ? {
            employeeId: saved.employee_id,
            changeKind: saved.change_kind as HrJobPayChangeKind,
            effectiveOn: iso(saved.effective_on),
            newJobTitle: saved.new_job_title,
            newDepartmentId: saved.new_department_id,
            newHomeLocationId: saved.new_home_location_id,
            newManagerEmployeeId: saved.new_manager_employee_id,
            newPayBasis: saved.new_pay_basis as HrJobPayChangePayBasis | null,
            newBaseWage: saved.new_base_wage,
            newHourlyRate: saved.new_hourly_rate,
            newPieceRate: saved.new_piece_rate,
          }
        : input.draft;
    if (change === undefined) throw changeNotFound();
    const effectiveOn = change.effectiveOn;

    const employee = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select([
        'id',
        'legal_entity_id',
        'is_foreign',
        'status',
        'erased_at',
        'display_name',
        'job_title',
        'department_id',
        'home_location_id',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', change.employeeId)
      .executeTakeFirst();
    if (!employee || employee.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên này');
    }
    await assertLegalEntityAllowed(ctx, employee.legal_entity_id);
    requireActive(employee);

    // Terms a signed addendum of this same change already wrote are its result, not its baseline and not a duplicate of it.
    const ownAddendum =
      saved !== null && saved.contract_addendum_id !== null
        ? await ctx.trx
            .selectFrom('ludy_hr.contract_addendum')
            .select('synced_employment_id')
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', saved.contract_addendum_id)
            .executeTakeFirst()
        : undefined;
    const { allRows } = await loadBaselineEmployment(
      ctx.trx,
      ctx.orgId,
      employee.legal_entity_id,
      employee.id,
      effectiveOn,
    );
    const terms = allRows.filter((r) => r.id !== (ownAddendum?.synced_employment_id ?? null));
    if (terms.length === 0) {
      throw new DomainError(
        'HR_EMPLOYMENT_NOT_FOUND',
        404,
        'Không tìm thấy hợp đồng lao động hiện tại của nhân viên này',
      );
    }
    const baseline = terms.find((r) => iso(r.effective_from) <= effectiveOn);
    if (!baseline) {
      throw new DomainError(
        'HR_LIFECYCLE_CHANGE_BEFORE_HIRE',
        422,
        'Ngày hiệu lực thay đổi không thể trước ngày bắt đầu hợp đồng đầu tiên của nhân viên',
      );
    }

    const { preview, beforeCalc, afterCalc } = await computePreviewWithCalculations(
      ctx.trx,
      ctx.orgId,
      employee,
      baseline,
      {
        effectiveOn,
        newPayBasis: change.newPayBasis ?? undefined,
        newBaseWage: change.newBaseWage ?? undefined,
        newHourlyRate: change.newHourlyRate ?? undefined,
        newPieceRate: change.newPieceRate ?? undefined,
      },
    );

    const lockedPayrollMonths: string[] = [];
    let duplicateEffectiveDate = false;
    if (preview.hasPayChange) {
      // A signed addendum that already wrote its terms leaves no pay to write, so a locked run no longer matters.
      const isPayWritten = (ownAddendum?.synced_employment_id ?? null) !== null;
      for (const month of isPayWritten ? [] : new Set([effectiveOn.slice(0, 7), preview.payrollEffectiveMonth])) {
        const { rows } = await sql<{ locked: boolean | null }>`
          SELECT ludy_hr.hr_stage6b_payroll_run_locked(
            ${ctx.orgId}::uuid,
            ${employee.legal_entity_id}::uuid,
            ${month}
          ) AS locked
        `.execute(ctx.trx);
        if (rows[0]?.locked !== false) lockedPayrollMonths.push(month);
      }
      const sameDay = await ctx.trx
        .selectFrom('ludy_hr.employee_lifecycle_change')
        .select([
          'id',
          'previous_pay_basis',
          'new_pay_basis',
          'previous_base_wage',
          'new_base_wage',
          'previous_hourly_rate',
          'new_hourly_rate',
          'previous_piece_rate',
          'new_piece_rate',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', employee.id)
        .where('effective_on', '=', effectiveOn)
        .where('status', 'in', ['pending_approval', 'scheduled'])
        .execute();
      duplicateEffectiveDate =
        terms.some((r) => iso(r.effective_from) === effectiveOn) ||
        sameDay.some((r) => r.id !== saved?.id && rowHasPayChange(r));
    }

    const managerId = change.newManagerEmployeeId ?? null;
    const hierarchyIssue =
      managerId === null
        ? 'none'
        : await hierarchyIssueOf(ctx.trx, ctx.orgId, employee.legal_entity_id, employee.id, managerId, saved !== null);

    const newDepartmentId = change.newDepartmentId ?? null;
    const newLocationId = change.newHomeLocationId ?? null;
    const departmentIds = [employee.department_id, newDepartmentId].filter((id): id is string => id !== null);
    const locationIds = [employee.home_location_id, newLocationId].filter((id): id is string => id !== null);
    const aiMeta = await readHrSelfAiMeta(ctx, false);
    const entity = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select('name')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', employee.legal_entity_id)
      .executeTakeFirst();
    const manager =
      managerId === null
        ? undefined
        : await ctx.trx
            .selectFrom('ludy_hr.payroll_employee')
            .select('display_name')
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', managerId)
            .executeTakeFirst();
    const departments =
      departmentIds.length === 0
        ? []
        : await ctx.trx
            .selectFrom('ludy_hr.department')
            .select(['id', 'name', 'legal_entity_id', 'archived_at'])
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', departmentIds)
            .execute();
    const locations =
      locationIds.length === 0
        ? []
        : await ctx.trx
            .selectFrom('ludy_hr.work_location')
            .select('name')
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', locationIds)
            .execute();

    // `create` has not checked a draft yet: refuse what it would refuse, with its codes. Its department guard
    // takes a row lock, which a read cannot, so the same three rules are applied to the row read above.
    if (saved === null && newDepartmentId !== null) {
      const next = departments.find((d) => d.id === newDepartmentId);
      if (!next) throw new DomainError('HR_DEPARTMENT_NOT_FOUND', 404, 'Không tìm thấy phòng ban này');
      if (next.legal_entity_id !== employee.legal_entity_id) {
        throw new DomainError('HR_DEPARTMENT_WRONG_ENTITY', 422, 'Phòng ban không thuộc pháp nhân của nhân viên');
      }
      if (next.archived_at !== null) {
        throw new DomainError('HR_DEPARTMENT_ARCHIVED', 409, 'Phòng ban này đã ngừng sử dụng, không thể gán cho nhân viên');
      }
    }
    if (saved === null && newLocationId !== null) {
      await resolveWorkLocation(ctx.trx, ctx.orgId, newLocationId, employee.legal_entity_id);
    }

    // The first id is 1, a different second one is 2, and an unchanged one keeps its alias.
    const aliasPair = (prefix: 'D' | 'L', previous: string | null, next: string | null) => {
      const previousAlias = previous === null ? null : `${prefix}1`;
      const nextAlias = next === null ? null : next === previous || previous === null ? `${prefix}1` : `${prefix}2`;
      return { previousAlias, nextAlias };
    };
    const department = aliasPair('D', employee.department_id, newDepartmentId);
    const location = aliasPair('L', employee.home_location_id, newLocationId);

    const forbidden = new Set<string>();
    for (const term of [
      employee.display_name,
      manager?.display_name,
      entity?.name,
      employee.job_title,
      change.newJobTitle,
      ...departments.map((d) => d.name),
      ...locations.map((l) => l.name),
      saved?.id,
      employee.id,
      employee.legal_entity_id,
      managerId,
      ...departmentIds,
      ...locationIds,
    ]) {
      const trimmed = term?.trim();
      if (trimmed && trimmed !== HR_ERASED_NAME) forbidden.add(trimmed);
    }

    const beforeIsPiece = preview.before.payBasis === 'piece_rate';
    const afterIsPiece = preview.after.payBasis === 'piece_rate';
    // Piece-rate preview runs with pieceCount=1 plus monthly allowances; compare raw per-piece rates alone.
    const grossBefore = beforeIsPiece ? (preview.before.pieceRate ?? beforeCalc.breakdown.pay.baseWage) : preview.before.gross;
    const grossAfter = afterIsPiece ? (preview.after.pieceRate ?? afterCalc.breakdown.pay.baseWage) : preview.after.gross;
    const payDeltaPct =
      beforeIsPiece !== afterIsPiece
        ? null
        : beforeIsPiece
          ? money(grossBefore).gt(0)
            ? money(grossAfter).minus(grossBefore).div(grossBefore).times(100).toDecimalPlaces(2).toFixed(2)
            : null
          : preview.payDeltaPct;

    return {
      changeId: saved?.id ?? null,
      lang: input.lang ?? 'vi',
      aiStopped: aiMeta.aiStopped,
      aiBudgetSpent: aiMeta.aiBudgetSpent,
      source: {
        localizationPack: preview.localizationPack,
        currency: preview.currency,
        changeKind: change.changeKind,
        status: saved === null ? 'draft' : saved.status === 'scheduled' ? 'scheduled' : 'pending_approval',
        employeeAlias: 'E1',
        previousDepartmentAlias: department.previousAlias,
        newDepartmentAlias: department.nextAlias,
        previousLocationAlias: location.previousAlias,
        newLocationAlias: location.nextAlias,
        newManagerAlias: managerId === null ? null : managerId === employee.id ? 'E1' : 'E2',
        titleChanged: (change.newJobTitle ?? null) !== null && change.newJobTitle !== employee.job_title,
        effectiveOn,
        payrollEffectiveMonth: preview.payrollEffectiveMonth,
        isMidMonth: preview.isMidMonth,
        midMonthProRataDelta: preview.midMonthProRataDelta,
        hasPayChange: preview.hasPayChange,
        previousPayBasis: preview.before.payBasis,
        newPayBasis: preview.after.payBasis,
        grossBefore,
        grossAfter,
        netBefore: preview.before.net,
        netAfter: preview.after.net,
        employerCostBefore: preview.before.totalEmployerCost,
        employerCostAfter: preview.after.totalEmployerCost,
        payDeltaPct,
        statutory:
          preview.localizationPack === 'vn' && preview.hasPayChange
            ? statutoryFigures(beforeCalc, afterCalc, preview.before.payBasis, preview.after.payBasis)
            : null,
        lockedPayrollMonths,
        duplicateEffectiveDate,
        // Ending the probation is what a conversion is for.
        activeProbation:
          change.changeKind !== 'probation_conversion' &&
          baseline.probation_end_on !== null &&
          iso(baseline.probation_end_on) >= effectiveOn,
        contractEndsBeforeEffective: baseline.contract_end_on !== null && iso(baseline.contract_end_on) < effectiveOn,
        hierarchyIssue,
      },
      forbiddenTerms: [...forbidden],
    };
  },
});

export const jobPayChangeBriefAudit = defineCommand({
  name: 'hr.job_pay_change.brief_audit',
  input: zHrJobPayChangeBriefAuditInput,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  writes: [],
  handler: async (ctx, input): Promise<{ ok: true }> => {
    userOf(ctx.actor);
    if (input.changeId !== null) {
      const change = await ctx.trx
        .selectFrom('ludy_hr.employee_lifecycle_change')
        .select('legal_entity_id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.changeId)
        .executeTakeFirst();
      if (!change) throw changeNotFound();
      await assertLegalEntityAllowed(ctx, change.legal_entity_id);
    }
    // Codes and counts only: no amount, name, title or note in the append-only audit event.
    ctx.audit({
      changeId: input.changeId,
      lang: input.lang,
      aiOk: input.aiOk,
      aiOutcome: input.aiOutcome,
      checkCount: input.checkCount,
      flaggedCheckCount: input.flaggedCheckCount,
      blockingCheckCount: input.blockingCheckCount,
    });
    return { ok: true };
  },
});

export interface JobPayChangeTodayWatchSignals {
  pendingApprovalCount: number;
  scheduledDueCount: number;
  /** The earliest effective date among the due ones. */
  scheduledDueSince: string | null;
}

/**
 * The two Stage 43 watches of `hr.today`: one grouped count over the open changes the caller's legal
 * entity scope covers. It reads no name, title, note or amount, and unseals nothing.
 */
export async function loadJobPayChangeTodayWatchSignals(
  ctx: QueryContext,
  todayVn: string,
): Promise<JobPayChangeTodayWatchSignals> {
  const { rows } = await sql<{ pending: number; due: number; due_since: string | null }>`
    SELECT
      pg_catalog.count(*) FILTER (WHERE c.status = 'pending_approval')::int AS pending,
      pg_catalog.count(*) FILTER (WHERE c.status = 'scheduled')::int AS due,
      (pg_catalog.min(c.effective_on) FILTER (WHERE c.status = 'scheduled'))::text AS due_since
    FROM ludy_hr.employee_lifecycle_change c
    INNER JOIN ludy_hr.payroll_employee e ON e.org_id = c.org_id AND e.id = c.employee_id
    WHERE c.org_id = ${ctx.orgId}::uuid
      AND (c.status = 'pending_approval' OR (c.status = 'scheduled' AND c.effective_on <= ${todayVn}::date))
      AND e.erased_at IS NULL
      AND ${legalEntityScopeSql('c.legal_entity_id')}
  `.execute(ctx.trx);
  const row = rows[0];
  return {
    pendingApprovalCount: row?.pending ?? 0,
    scheduledDueCount: row?.due ?? 0,
    scheduledDueSince: row?.due_since ?? null,
  };
}

export const hrJobPayChangeCommands = [
  jobPayChangeCreate,
  jobPayChangeApprove,
  jobPayChangeReject,
  jobPayChangeCancel,
  jobPayChangeApplyDue,
  jobPayChangeBriefAudit,
];

export const hrJobPayChangeQueries = [jobPayChangePreview, jobPayChangeList, jobPayChangeBriefRead];
