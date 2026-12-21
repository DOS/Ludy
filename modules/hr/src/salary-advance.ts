// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 6B + Stage 10B (#4527, #6406) salary advance 2-level workflow, configurable policy & Art. 101(2) civic-duty cap,
// informational net-pay preview, and multi-run installment offset schedule (`ludy_hr.salary_advance_installment`).
import { sql } from 'kysely';
import type { HrSalaryAdvanceInstallmentStatus, MemberRole } from '@ludy/db';
import { kernelManifest } from '@ludy/kernel';
import {
  HR_ERASED_NAME,
  tableWrite,
  zHrAdvanceDecide,
  zHrAdvanceList,
  zHrAdvanceRef,
  zHrAdvanceSettingsGet,
  zHrAdvanceSettingsSet,
  zHrSelfAdvanceList,
  zHrSelfAdvancePreview,
  zHrSelfAdvanceSubmit,
  type HrAdvanceActionResult,
  type HrAdvanceInstallmentInput,
  type HrAdvanceInstallmentView,
  type HrAdvanceRequestView,
  type HrAdvanceSettings,
  type HrSalaryAdvanceCapMode,
  type HrSalaryAdvanceReasonKind,
  type HrSelfAdvanceListResult,
  type HrSelfAdvancePreviewResult,
  type HrSelfAdvancePreviewScheduleRow,
  type HrSelfAdvanceSubmitResult,
} from '@ludy/kernel-contract';
import {
  calculatePayroll,
  Decimal,
  money,
  PAYROLL_RULES,
  PayrollRefusedError,
  toMoney,
  type ContractKind,
  type PayBasis,
  type PayrollEmployment,
  type PayrollMonthInputs,
  type Region,
} from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { MANAGERS, lockEmployeeErasure, userOf } from './employees.ts';
import { resolveSelfEmployee, selfNotLinked, STAFF_ROLES } from './leave-requests.ts';
import { hrManifest } from './manifest.ts';
import { LINE_UPDATE_COLUMNS, lockOvertimeRun, syncEmployeeDraftPayrollStage6b } from './payroll-run.ts';
import {
  assertDraftOrNoPayrollRun,
  assertStage6bL1Authority,
  assertStage6bNotSelfApprover,
  assertStage6bRejectAuthority,
  isSoleOwnerOrg,
  isoTimestamp,
  loadActiveEmployeeStatus,
  loadDepartmentNameMap,
  loadLockedPayrollMonths,
  loadManagedDepartmentSet,
  normalizeStage6bMoney,
  requireStage6bRole,
  resolveTwoLevelInitialStatus,
} from './stage6b-shared.ts';

const advanceNotFound = () =>
  new DomainError('HR_SALARY_ADVANCE_NOT_FOUND', 404, 'Không tìm thấy đơn tạm ứng lương này');

type MoneyDecimal = ReturnType<typeof money>;
const invalidAdvanceState = (msg: string) =>
  new DomainError('HR_SALARY_ADVANCE_INVALID_STATE', 409, msg);
const invalidSchedule = (msg: string) =>
  new DomainError('HR_ADVANCE_SCHEDULE_INVALID', 422, msg);

export interface HrSalaryAdvanceAiSource {
  pseudonym: 'E1';
  forbiddenNames: string[];
  capBasisKind: 'agreed_policy' | 'statutory_civic_duty';
  advanceReasonKind: HrSalaryAdvanceReasonKind;
  preview: HrSelfAdvancePreviewResult;
}

interface RawAdvanceRow {
  id: string;
  legal_entity_id: string;
  employee_id: string;
  employee_name: string | null;
  department_id: string | null;
  department_name: string | null;
  month: string;
  amount: string;
  installment_months: number;
  advance_reason_kind: HrSalaryAdvanceReasonKind;
  cap_policy_percent: string | null;
  cap_warning: boolean;
  cap_override_note: string | null;
  reason: string | null;
  status: HrAdvanceRequestView['status'];
  l1_approver_user_id: string | null;
  l1_acted_at: Date | string | null;
  final_acted_by: string | null;
  final_acted_at: Date | string | null;
  decision_note: string | null;
  payroll_run_id: string | null;
  payroll_run_locked?: boolean;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RawInstallmentRow {
  id: string;
  request_id: string;
  installment_no: number;
  month: string;
  amount: string;
  status: HrSalaryAdvanceInstallmentStatus;
  payroll_run_id: string | null;
}

interface RawAdvanceBasisRow {
  employment_id: string | null;
  effective_from: Date | string | null;
  contract_type: ContractKind | null;
  region: Region | null;
  base_wage: string | null;
  pay_basis: PayBasis | null;
  hourly_rate: string | null;
  piece_rate: string | null;
  scheduled_hours_per_day: string | null;
  tax_resident: boolean | null;
  term_months: number | null;
  dependent_count: number | null;
  working_days: string | null;
  attendance_days: string | null;
  is_foreign: boolean | null;
}

export function addMonthOffset(month: string, offset: number): string {
  const [yearStr, monthStr] = month.split('-');
  const year = Number(yearStr);
  const m = Number(monthStr);
  if (!Number.isInteger(year) || !Number.isInteger(m) || m < 1 || m > 12 || offset < 0) {
    throw invalidSchedule('Tháng bắt đầu khấu trừ không hợp lệ');
  }
  const totalMonths = year * 12 + (m - 1) + offset;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = (totalMonths % 12) + 1;
  return `${String(targetYear).padStart(4, '0')}-${String(targetMonth).padStart(2, '0')}`;
}

export function buildInstallmentSchedule(
  totalAmountRaw: string,
  startMonth: string,
  installmentMonths: number,
  customInstallments?: readonly HrAdvanceInstallmentInput[],
): { schedule: HrSelfAdvancePreviewScheduleRow[]; months: string[] } {
  const total = money(totalAmountRaw).toDecimalPlaces(2);
  if (total.lessThanOrEqualTo(0)) {
    return { schedule: [], months: [startMonth] };
  }

  if (customInstallments && customInstallments.length > 0) {
    if (customInstallments.length !== installmentMonths) {
      throw invalidSchedule('Số kỳ trả góp không khớp với danh sách phân bổ theo tháng');
    }
    const seenMonths = new Set<string>();
    const sorted = [...customInstallments].sort((a, b) => (a.month < b.month ? -1 : a.month > b.month ? 1 : 0));
    let runningTotal = money('0');
    const schedule: HrSelfAdvancePreviewScheduleRow[] = [];
    for (let idx = 0; idx < sorted.length; idx += 1) {
      const item = sorted[idx]!;
      if (item.month < startMonth) {
        throw invalidSchedule('Tháng khấu trừ từng kỳ không được sớm hơn tháng đề nghị tạm ứng');
      }
      if (seenMonths.has(item.month)) {
        throw invalidSchedule('Mỗi đơn tạm ứng chỉ được có tối đa một kỳ khấu trừ trong cùng một tháng');
      }
      seenMonths.add(item.month);
      const amt = money(item.amount).toDecimalPlaces(2);
      if (amt.lessThanOrEqualTo(0)) {
        throw invalidSchedule('Số tiền mỗi kỳ khấu trừ phải lớn hơn 0');
      }
      runningTotal = runningTotal.plus(amt);
      schedule.push({
        installmentNo: idx + 1,
        month: item.month,
        amount: normalizeStage6bMoney(amt.toFixed()),
      });
    }
    if (!runningTotal.equals(total)) {
      throw invalidSchedule('Tổng các kỳ khấu trừ phải bằng đúng số tiền tạm ứng đã nhập');
    }
    return { schedule, months: schedule.map((row) => row.month) };
  }

  if (!Number.isInteger(installmentMonths) || installmentMonths < 1 || installmentMonths > 12) {
    throw invalidSchedule('Số kỳ khấu trừ phải từ 1 đến 12 tháng');
  }
  const n = installmentMonths;
  if (n === 1) {
    return {
      schedule: [{ installmentNo: 1, month: startMonth, amount: normalizeStage6bMoney(total.toFixed()) }],
      months: [startMonth],
    };
  }

  const perPeriod = total.isInteger()
    ? total.div(n).floor()
    : total.div(n).toDecimalPlaces(2, Decimal.ROUND_DOWN);
  if (perPeriod.lessThanOrEqualTo(0)) {
    throw invalidSchedule('Số tiền mỗi kỳ khấu trừ quá nhỏ để chia theo số tháng đã chọn');
  }
  const finalAmount = total.minus(perPeriod.mul(n - 1)).toDecimalPlaces(2);
  if (finalAmount.lessThanOrEqualTo(0)) {
    throw invalidSchedule('Số tiền kỳ cuối phải lớn hơn 0');
  }

  const schedule: HrSelfAdvancePreviewScheduleRow[] = [];
  for (let idx = 0; idx < n; idx += 1) {
    const rowMonth = addMonthOffset(startMonth, idx);
    const rowAmount = idx === n - 1 ? finalAmount : perPeriod;
    schedule.push({
      installmentNo: idx + 1,
      month: rowMonth,
      amount: normalizeStage6bMoney(rowAmount.toFixed()),
    });
  }
  return { schedule, months: schedule.map((row) => row.month) };
}

export async function readAdvancePolicy(
  trx: QueryContext['trx'],
  orgId: string,
): Promise<HrAdvanceSettings> {
  const row = await trx
    .selectFrom('ludy_kernel.tenant')
    .select(['hr_advance_cap_percent', 'hr_advance_cap_mode'])
    .where('org_id', '=', orgId)
    .executeTakeFirst();
  return {
    capPercent: normalizeStage6bMoney(row?.hr_advance_cap_percent ?? '50'),
    capMode: (row?.hr_advance_cap_mode ?? 'reject') as HrSalaryAdvanceCapMode,
  };
}

interface RawAdvanceTermSnapshot {
  id: string;
  effective_from: string;
  contract_type: ContractKind;
  region: Region;
  base_wage: string;
  pay_basis: PayBasis;
  hourly_rate: string | null;
  piece_rate: string | null;
  scheduled_hours_per_day: string;
  tax_resident: boolean;
  term_months: number | null;
}

function advanceMonthBounds(month: string): { start: string; end: string } {
  const [yStr, mStr] = month.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return {
    start: `${month}-01`,
    end: `${month}-${String(lastDay).padStart(2, '0')}`,
  };
}

async function loadEmployeeAdvanceBasis(
  trx: QueryContext['trx'],
  orgId: string,
  employeeId: string,
  month: string,
  callerUserId?: string,
): Promise<RawAdvanceBasisRow | null> {
  const empRow = await trx
    .selectFrom('ludy_hr.payroll_employee')
    .select(['legal_entity_id', 'erased_at', 'is_foreign', 'user_id', 'advance_terms_snapshot'])
    .where('org_id', '=', orgId)
    .where('id', '=', employeeId)
    .executeTakeFirst();
  if (!empRow || empRow.erased_at !== null) return null;

  const rawSnap = empRow.advance_terms_snapshot;
  const terms: RawAdvanceTermSnapshot[] = Array.isArray(rawSnap) ? (rawSnap as RawAdvanceTermSnapshot[]) : [];
  if (terms.length === 0) return null;

  const { start: monthStart, end: monthEnd } = advanceMonthBounds(month);
  const sorted = [...terms].sort((a, b) =>
    a.effective_from < b.effective_from ? -1 : a.effective_from > b.effective_from ? 1 : 0,
  );
  const activeBeforeStart = sorted.filter((t) => t.effective_from <= monthStart);
  const term =
    activeBeforeStart.length > 0
      ? activeBeforeStart[activeBeforeStart.length - 1]!
      : sorted.find((t) => t.effective_from <= monthEnd);
  if (!term) return null;

  const isSelfCaller = callerUserId !== undefined && empRow.user_id === callerUserId;
  let dependentCount = 0;
  if (isSelfCaller) {
    const depRows = await sql<{ registered_on: string | null; ended_on: string | null }>`
      SELECT registered_on, ended_on
        FROM ludy_hr.self_payroll_dependents(${orgId}::uuid)
    `.execute(trx);
    dependentCount = depRows.rows.filter(
      (d) =>
        d.registered_on !== null &&
        d.registered_on <= monthEnd &&
        (d.ended_on === null || d.ended_on >= monthStart),
    ).length;
  } else {
    const depRows = await trx
      .selectFrom('ludy_hr.payroll_dependent')
      .select(['id'])
      .where('org_id', '=', orgId)
      .where('employee_id', '=', employeeId)
      .where('registered_on', '<=', monthEnd)
      .where((eb) => eb.or([eb('ended_on', 'is', null), eb('ended_on', '>=', monthStart)]))
      .execute();
    dependentCount = depRows.length;
  }

  const [runRow, attRows] = await Promise.all([
    trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['working_days'])
      .where('org_id', '=', orgId)
      .where('legal_entity_id', '=', empRow.legal_entity_id)
      .where('month', '=', month)
      .executeTakeFirst(),
    trx
      .selectFrom('ludy_hr.attendance_log')
      .select(['status'])
      .where('org_id', '=', orgId)
      .where('employee_id', '=', employeeId)
      .where('work_date', '>=', monthStart)
      .where('work_date', '<=', monthEnd)
      .execute(),
  ]);

  let attDays = money('0');
  for (const a of attRows) {
    attDays = attDays.plus(a.status === 'half_day' ? '0.5' : '1');
  }

  return {
    employment_id: term.id,
    effective_from: term.effective_from,
    contract_type: term.contract_type,
    region: term.region,
    base_wage: term.base_wage,
    pay_basis: term.pay_basis ?? 'monthly',
    hourly_rate: term.hourly_rate,
    piece_rate: term.piece_rate,
    scheduled_hours_per_day: term.scheduled_hours_per_day ?? '8',
    tax_resident: term.tax_resident ?? true,
    term_months: term.term_months,
    dependent_count: dependentCount,
    working_days: runRow?.working_days ?? '26',
    attendance_days: attDays.toDecimalPlaces(2).toFixed(),
    is_foreign: empRow.is_foreign,
  };
}

function computeMonthlySalaryBasis(basis: RawAdvanceBasisRow | null): MoneyDecimal {
  if (!basis || basis.base_wage === null) return money('0');
  const payBasis = basis.pay_basis ?? 'monthly';
  if (payBasis === 'hourly') {
    const rate = money(basis.hourly_rate ?? basis.base_wage);
    const hoursPerDay = money(basis.scheduled_hours_per_day ?? '8');
    const workingDays = money(basis.working_days ?? '26');
    return rate.mul(hoursPerDay).mul(workingDays).toDecimalPlaces(0);
  }
  return money(basis.base_wage).toDecimalPlaces(0);
}

async function loadActiveUnOffsetBalance(
  trx: QueryContext['trx'],
  orgId: string,
  employeeId: string,
  excludeRequestId?: string,
): Promise<{ totalActive: MoneyDecimal; scheduledForMonth: (targetMonth: string) => MoneyDecimal }> {
  let instQ = trx
    .selectFrom('ludy_hr.salary_advance_installment as i')
    .innerJoin('ludy_hr.salary_advance_request as r', (j) =>
      j.onRef('r.org_id', '=', 'i.org_id').onRef('r.id', '=', 'i.request_id'),
    )
    .select(['i.month', 'i.amount'])
    .where('i.org_id', '=', orgId)
    .where('i.employee_id', '=', employeeId)
    .where('i.status', '=', 'scheduled')
    .where('r.status', 'in', ['pending_l1', 'pending_final', 'approved']);
  if (excludeRequestId) {
    instQ = instQ.where('r.id', '!=', excludeRequestId);
  }
  const instRows = await instQ.execute();

  // Include legacy rows (inserted directly via SQL without installment rows) that are not linked to an approved payroll run.
  let legacyQ = trx
    .selectFrom('ludy_hr.salary_advance_request as r')
    .leftJoin('ludy_hr.payroll_run as pr', (j) =>
      j.onRef('pr.org_id', '=', 'r.org_id').onRef('pr.id', '=', 'r.payroll_run_id'),
    )
    .select(['r.month', 'r.amount'])
    .where('r.org_id', '=', orgId)
    .where('r.employee_id', '=', employeeId)
    .where('r.status', 'in', ['pending_l1', 'pending_final', 'approved'])
    .where(sql<boolean>`NOT EXISTS (
      SELECT 1 FROM ludy_hr.salary_advance_installment i
       WHERE i.org_id = r.org_id AND i.request_id = r.id
    )`)
    .where((eb) => eb.or([eb('r.payroll_run_id', 'is', null), eb('pr.status', '!=', 'approved')]));
  if (excludeRequestId) {
    legacyQ = legacyQ.where('r.id', '!=', excludeRequestId);
  }
  const legacyRows = await legacyQ.execute();

  let total = money('0');
  const byMonth = new Map<string, MoneyDecimal>();
  for (const row of [...instRows, ...legacyRows]) {
    const amt = money(row.amount);
    total = total.plus(amt);
    byMonth.set(row.month, (byMonth.get(row.month) ?? money('0')).plus(amt));
  }
  return {
    totalActive: total,
    scheduledForMonth: (targetMonth: string) => byMonth.get(targetMonth) ?? money('0'),
  };
}

interface ComputedAdvanceEvaluation {
  preview: HrSelfAdvancePreviewResult;
  schedule: HrSelfAdvancePreviewScheduleRow[];
  months: string[];
  hasTerms: boolean;
  capMode: HrSalaryAdvanceCapMode;
}

async function evaluateSalaryAdvance(
  trx: QueryContext['trx'],
  orgId: string,
  emp: { id: string; legal_entity_id: string },
  input: {
    month: string;
    amount: string;
    installmentMonths: number;
    advanceReasonKind: HrSalaryAdvanceReasonKind;
    installments?: readonly HrAdvanceInstallmentInput[];
  },
  options?: { excludeRequestId?: string; callerUserId?: string },
): Promise<ComputedAdvanceEvaluation> {
  const [policy, basis, activeBalances, lockedMonths] = await Promise.all([
    readAdvancePolicy(trx, orgId),
    loadEmployeeAdvanceBasis(trx, orgId, emp.id, input.month, options?.callerUserId),
    loadActiveUnOffsetBalance(trx, orgId, emp.id, options?.excludeRequestId),
    loadLockedPayrollMonths(trx, orgId, emp.legal_entity_id),
  ]);

  const { schedule, months } = buildInstallmentSchedule(
    input.amount,
    input.month,
    input.installmentMonths,
    input.installments,
  );
  const lockedSet = new Set(lockedMonths);
  const lockedInstallmentMonths = [...new Set(months)].filter((m) => lockedSet.has(m));
  const payrollRunLocked = lockedInstallmentMonths.length > 0;

  // Under Labor Code 2019 Art. 101(2), qualifying civic-duty leave allows up to 1 month salary (100%).
  // Under Art. 101(1), ordinary advances follow the org's agreed configurable policy (default 50%).
  const capPolicyPercent = input.advanceReasonKind === 'civic_duty' ? '100' : policy.capPercent;
  const monthlySalaryBasis = computeMonthlySalaryBasis(basis);
  const statutoryMaxAmount = monthlySalaryBasis.mul(money(capPolicyPercent)).div(100).toDecimalPlaces(0);
  const requestedAmount = money(input.amount).toDecimalPlaces(2);
  const projectedTotalExposure = activeBalances.totalActive.plus(requestedAmount);
  const rawHeadroom = statutoryMaxAmount.minus(activeBalances.totalActive);
  const remainingCapHeadroom = rawHeadroom.greaterThan(0) ? rawHeadroom : money('0');
  const exceedsCap = basis === null
    ? requestedAmount.greaterThan(0)
    : projectedTotalExposure.greaterThan(statutoryMaxAmount);
  const blockedByCap = exceedsCap && (input.advanceReasonKind === 'civic_duty' || policy.capMode === 'reject');

  const standardWorkingDays = money(basis?.working_days ?? '26');
  const earnedDays = money(basis?.attendance_days ?? '0');
  const ratioRaw = standardWorkingDays.greaterThan(0)
    ? earnedDays.div(standardWorkingDays)
    : money('0');
  const earnedRatio = ratioRaw.greaterThan(1) ? money('1') : ratioRaw;
  const earnedSalaryEstimate = basis ? monthlySalaryBasis.mul(earnedRatio).toDecimalPlaces(0) : money('0');
  const exceedsEarnedWage = requestedAmount.greaterThan(0) && projectedTotalExposure.greaterThan(earnedSalaryEstimate);

  const firstInstallmentAmount = money(schedule[0]?.amount ?? '0');
  const existingMonthAdvances = activeBalances.scheduledForMonth(input.month);

  let estimatedGross = monthlySalaryBasis;
  let estimatedNetBeforeAdvance = monthlySalaryBasis.minus(existingMonthAdvances);
  let estimatedNetAfterFirstInstallment = estimatedNetBeforeAdvance.minus(firstInstallmentAmount);

  if (basis && basis.contract_type && basis.region) {
    const payBasis: PayBasis = basis.pay_basis ?? 'monthly';
    const employment: PayrollEmployment = {
      region: basis.region,
      contract: basis.contract_type,
      contractTermMonths: basis.term_months,
      resident: basis.tax_resident ?? true,
      isForeign: basis.is_foreign ?? false,
      insured: basis.contract_type !== 'none',
      payBasis,
      baseWage: toMoney(money(basis.base_wage ?? '0')),
      ...(basis.hourly_rate !== null ? { hourlyRate: toMoney(money(basis.hourly_rate)) } : {}),
      ...(basis.piece_rate !== null ? { pieceRate: toMoney(money(basis.piece_rate)) } : {}),
      allowances: [],
    };
    const hoursPerDay = money(basis.scheduled_hours_per_day ?? '8');
    const baseMonthInputs: PayrollMonthInputs = {
      month: input.month,
      standardWorkingDays: basis.working_days ?? '26',
      ...(payBasis === 'hourly' ? { workedHours: toMoney(standardWorkingDays.mul(hoursPerDay)) } : {}),
      ...(payBasis === 'piece_rate' ? { pieceCount: '1' } : {}),
      dependents: Array.from({ length: Math.max(0, basis.dependent_count ?? 0) }, () => ({ ownMonthlyIncome: '0' })),
      deductions: existingMonthAdvances.greaterThan(0)
        ? [{ label: 'advance', kind: 'advance', amount: toMoney(existingMonthAdvances) }]
        : [],
    };
    try {
      const beforeCalc = calculatePayroll(employment, baseMonthInputs, PAYROLL_RULES);
      estimatedGross = money(beforeCalc.gross);
      estimatedNetBeforeAdvance = money(beforeCalc.net);
      if (firstInstallmentAmount.greaterThan(0)) {
        const totalMonthAdvance = existingMonthAdvances.plus(firstInstallmentAmount);
        const afterCalc = calculatePayroll(
          employment,
          {
            ...baseMonthInputs,
            deductions: [{ label: 'advance', kind: 'advance', amount: toMoney(totalMonthAdvance) }],
          },
          PAYROLL_RULES,
        );
        estimatedNetAfterFirstInstallment = money(afterCalc.net);
      } else {
        estimatedNetAfterFirstInstallment = estimatedNetBeforeAdvance;
      }
    } catch (err) {
      if (!(err instanceof PayrollRefusedError)) throw err;
    }
  }

  return {
    schedule,
    months,
    hasTerms: basis !== null,
    capMode: policy.capMode,
    preview: {
      month: input.month,
      employeeId: emp.id,
      baseWage: normalizeStage6bMoney(basis?.base_wage ?? '0'),
      payBasis: basis?.pay_basis ?? 'monthly',
      monthlySalaryBasis: normalizeStage6bMoney(monthlySalaryBasis.toFixed()),
      capPolicyPercent,
      capMode: policy.capMode,
      statutoryMaxAmount: normalizeStage6bMoney(statutoryMaxAmount.toFixed()),
      earnedDays: normalizeStage6bMoney(earnedDays.toFixed()),
      standardWorkingDays: normalizeStage6bMoney(standardWorkingDays.toFixed()),
      earnedSalaryEstimate: normalizeStage6bMoney(earnedSalaryEstimate.toFixed()),
      activeUnOffsetBalance: normalizeStage6bMoney(activeBalances.totalActive.toFixed()),
      requestedAmount: normalizeStage6bMoney(requestedAmount.toFixed()),
      projectedTotalExposure: normalizeStage6bMoney(projectedTotalExposure.toFixed()),
      remainingCapHeadroom: normalizeStage6bMoney(remainingCapHeadroom.toFixed()),
      exceedsStatutoryCap: exceedsCap,
      exceedsEarnedWage,
      blockedByCap,
      payrollRunLocked,
      lockedInstallmentMonths,
      estimatedGross: normalizeStage6bMoney(estimatedGross.toFixed()),
      estimatedNetBeforeAdvance: normalizeStage6bMoney(estimatedNetBeforeAdvance.toFixed()),
      estimatedNetAfterFirstInstallment: normalizeStage6bMoney(estimatedNetAfterFirstInstallment.toFixed()),
      firstInstallmentAmount: normalizeStage6bMoney(firstInstallmentAmount.toFixed()),
      netBelowZero: estimatedNetAfterFirstInstallment.lessThan(0),
      installmentSchedule: schedule,
    },
  };
}

function capExceededError(
  advanceReasonKind: HrSalaryAdvanceReasonKind,
  capPercent: string,
  hasTerms: boolean,
): DomainError {
  if (!hasTerms) {
    return new DomainError(
      'HR_SALARY_ADVANCE_CAP_EXCEEDED',
      422,
      'Chưa có hợp đồng hoặc mức lương hiệu lực trong tháng để đối chiếu hạn mức tạm ứng',
    );
  }
  if (advanceReasonKind === 'civic_duty') {
    return new DomainError(
      'HR_SALARY_ADVANCE_CAP_EXCEEDED',
      422,
      'Tổng số tiền tạm ứng vượt giới hạn 1 tháng lương (100%) theo Điều 101(2) Bộ luật Lao động 2019 cho trường hợp thực hiện nghĩa vụ công dân',
    );
  }
  return new DomainError(
    'HR_SALARY_ADVANCE_CAP_EXCEEDED',
    422,
    `Tổng dư tạm ứng vượt hạn mức chính sách nội bộ (${capPercent}% mức lương tháng). Bạn có thể chia nhiều kỳ khấu trừ hoặc liên hệ quản lý nếu cần điều chỉnh chính sách`,
  );
}

async function loadInstallmentsByRequestId(
  trx: QueryContext['trx'],
  orgId: string,
  requestIds: readonly string[],
): Promise<Map<string, HrAdvanceInstallmentView[]>> {
  const byRequest = new Map<string, HrAdvanceInstallmentView[]>();
  if (requestIds.length === 0) return byRequest;
  const rows = (await trx
    .selectFrom('ludy_hr.salary_advance_installment')
    .select(['id', 'request_id', 'installment_no', 'month', 'amount', 'status', 'payroll_run_id'])
    .where('org_id', '=', orgId)
    .where('request_id', 'in', [...requestIds])
    .orderBy('installment_no', 'asc')
    .execute()) as RawInstallmentRow[];
  for (const row of rows) {
    const list = byRequest.get(row.request_id) ?? [];
    list.push({
      id: row.id,
      installmentNo: row.installment_no,
      month: row.month,
      amount: normalizeStage6bMoney(row.amount),
      status: row.status,
      payrollRunId: row.payroll_run_id,
    });
    byRequest.set(row.request_id, list);
  }
  return byRequest;
}

function mapAdvanceView(
  row: RawAdvanceRow,
  ctx: {
    callerUserId: string;
    callerRole: MemberRole;
    callerEmployeeId: string | null;
    managedDeptIds: ReadonlySet<string>;
    soleOwnerOpc: boolean;
    installments?: HrAdvanceInstallmentView[];
  },
): HrAdvanceRequestView {
  const isOwnerOrAdmin = ctx.callerRole === 'owner' || ctx.callerRole === 'admin';
  const isSelf = ctx.callerEmployeeId === row.employee_id || (row.created_by !== null && row.created_by === ctx.callerUserId);
  const isActiveDeptMgr = row.department_id !== null && ctx.managedDeptIds.has(row.department_id);
  const isPending = row.status === 'pending_l1' || row.status === 'pending_final';
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    employeeId: row.employee_id,
    employeeName: row.employee_name ?? HR_ERASED_NAME,
    departmentId: row.department_id,
    departmentName: row.department_name,
    month: row.month,
    amount: normalizeStage6bMoney(row.amount),
    reason: row.reason,
    status: row.status,
    l1ApproverUserId: row.l1_approver_user_id,
    l1ActedAt: isoTimestamp(row.l1_acted_at),
    finalActedBy: row.final_acted_by,
    finalActedAt: isoTimestamp(row.final_acted_at),
    decisionNote: row.decision_note,
    payrollRunId: row.payroll_run_id,
    createdAt: isoTimestamp(row.created_at) ?? new Date().toISOString(),
    updatedAt: isoTimestamp(row.updated_at) ?? new Date().toISOString(),
    canApproveL1: row.status === 'pending_l1' && (!isSelf || ctx.soleOwnerOpc) && (isActiveDeptMgr || isOwnerOrAdmin),
    canApproveFinal: row.status === 'pending_final' && isOwnerOrAdmin && (!isSelf || ctx.soleOwnerOpc),
    canCancel: isPending && (ctx.callerEmployeeId === row.employee_id || isOwnerOrAdmin),
    payrollRunLocked: Boolean(row.payroll_run_locked),
    installmentMonths: row.installment_months ?? 1,
    advanceReasonKind: row.advance_reason_kind ?? 'general',
    capPolicyPercent: row.cap_policy_percent === null ? null : normalizeStage6bMoney(row.cap_policy_percent),
    capWarning: Boolean(row.cap_warning),
    capOverrideNote: row.cap_override_note ?? null,
    installments: ctx.installments ?? [],
  };
}

export const selfSalaryAdvancePreview = defineQuery({
  name: 'hr.self.salary_advance.preview',
  input: zHrSelfAdvancePreview,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<HrSelfAdvancePreviewResult> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();
    const evaluation = await evaluateSalaryAdvance(
      ctx.trx,
      ctx.orgId,
      emp,
      {
        month: input.month,
        amount: input.amount,
        installmentMonths: input.installmentMonths,
        advanceReasonKind: input.advanceReasonKind,
        ...(input.installments !== undefined ? { installments: input.installments } : {}),
      },
      { callerUserId },
    );
    return evaluation.preview;
  },
});

export const selfSalaryAdvanceAiSource = defineQuery({
  name: 'hr.self.salary_advance.ai_source',
  input: zHrSelfAdvancePreview,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<HrSalaryAdvanceAiSource> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();
    const [evaluation, memberRes, tenantRow, entityRow] = await Promise.all([
      evaluateSalaryAdvance(
        ctx.trx,
        ctx.orgId,
        emp,
        {
          month: input.month,
          amount: input.amount,
          installmentMonths: input.installmentMonths,
          advanceReasonKind: input.advanceReasonKind,
          ...(input.installments !== undefined ? { installments: input.installments } : {}),
        },
        { callerUserId },
      ),
      sql<{ email: string | null; display_name: string | null }>`
        SELECT email, display_name
          FROM ludy_kernel.member_profiles(${[callerUserId]}::uuid[])
      `.execute(ctx.trx),
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['name'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['name'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', emp.legal_entity_id)
        .executeTakeFirst(),
    ]);
    const memberRow = memberRes.rows[0];
    const forbiddenNames = [
      emp.display_name,
      memberRow?.display_name ?? null,
      memberRow?.email ?? null,
      tenantRow?.name ?? null,
      entityRow?.name ?? null,
    ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
    return {
      pseudonym: 'E1',
      forbiddenNames,
      capBasisKind: input.advanceReasonKind === 'civic_duty' ? 'statutory_civic_duty' : 'agreed_policy',
      advanceReasonKind: input.advanceReasonKind,
      preview: evaluation.preview,
    };
  },
});

export const salaryAdvanceSettingsGet = defineQuery({
  name: 'hr.salary_advance.settings.get',
  input: zHrAdvanceSettingsGet,
  access: STAFF_ROLES,
  handler: async (ctx): Promise<HrAdvanceSettings> => readAdvancePolicy(ctx.trx, ctx.orgId),
});

export const salaryAdvanceSettingsSet = defineCommand({
  name: 'hr.salary_advance.settings.set',
  input: zHrAdvanceSettingsSet,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'tenant', ['hr_advance_cap_percent', 'hr_advance_cap_mode']),
  ],
  handler: async (ctx, input): Promise<HrAdvanceSettings> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên đã đăng nhập mới thay đổi được chính sách tạm ứng');
    }
    const previous = await readAdvancePolicy(ctx.trx, ctx.orgId);
    const normalizedPercent = money(input.capPercent).toDecimalPlaces(2).toFixed(2);
    await ctx.trx
      .updateTable('ludy_kernel.tenant')
      .set({
        hr_advance_cap_percent: normalizedPercent,
        hr_advance_cap_mode: input.capMode,
      })
      .where('org_id', '=', ctx.orgId)
      .execute();
    const nextSettings: HrAdvanceSettings = {
      capPercent: normalizeStage6bMoney(normalizedPercent),
      capMode: input.capMode,
    };
    ctx.audit({
      previousMode: previous.capMode,
      capMode: input.capMode,
      capPercent: normalizedPercent,
    });
    return nextSettings;
  },
});

export const selfSalaryAdvanceSubmit = defineCommand({
  name: 'hr.self.salary_advance.submit',
  input: zHrSelfAdvanceSubmit,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'salary_advance_request', [
      'id',
      'legal_entity_id',
      'employee_id',
      'department_id',
      'month',
      'amount',
      'installment_months',
      'advance_reason_kind',
      'cap_policy_percent',
      'cap_warning',
      'cap_override_note',
      'reason',
      'status',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'salary_advance_installment', [
      'id',
      'legal_entity_id',
      'request_id',
      'employee_id',
      'installment_no',
      'month',
      'amount',
      'status',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrSelfAdvanceSubmitResult> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    const installmentMonths = input.installmentMonths ?? input.installments?.length ?? 1;
    const advanceReasonKind: HrSalaryAdvanceReasonKind = input.advanceReasonKind ?? 'general';
    const { schedule, months } = buildInstallmentSchedule(
      input.amount,
      input.month,
      installmentMonths,
      input.installments,
    );
    const uniqueSortedMonths = [...new Set(months)].sort();
    for (const m of uniqueSortedMonths) {
      await lockOvertimeRun(ctx.trx, ctx.orgId, emp.legal_entity_id, m);
    }
    await lockEmployeeErasure(ctx.trx, ctx.orgId, emp.id);

    const record = await loadActiveEmployeeStatus(ctx.trx, ctx.orgId, emp.id);
    if (!record || record.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã được xóa theo yêu cầu');
    }
    if (record.status !== 'active') {
      throw new DomainError('HR_EMPLOYEE_ENDED', 409, 'Nhân viên đã nghỉ việc, không thể gửi đơn tạm ứng lương');
    }
    for (const m of uniqueSortedMonths) {
      await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, record.legal_entity_id, m);
    }

    const evaluation = await evaluateSalaryAdvance(
      ctx.trx,
      ctx.orgId,
      { id: emp.id, legal_entity_id: record.legal_entity_id },
      {
        month: input.month,
        amount: input.amount,
        installmentMonths,
        advanceReasonKind,
        ...(input.installments !== undefined ? { installments: input.installments } : {}),
      },
      { callerUserId },
    );
    if (evaluation.preview.blockedByCap) {
      throw capExceededError(advanceReasonKind, evaluation.preview.capPolicyPercent, evaluation.hasTerms);
    }

    const initialStatus = await resolveTwoLevelInitialStatus(ctx.trx, ctx.orgId, record.department_id, callerUserId);
    const amount = normalizeStage6bMoney(input.amount);
    const inserted = await ctx.trx
      .insertInto('ludy_hr.salary_advance_request')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: record.legal_entity_id,
        employee_id: emp.id,
        department_id: record.department_id,
        month: input.month,
        amount,
        installment_months: schedule.length,
        advance_reason_kind: advanceReasonKind,
        cap_policy_percent: money(evaluation.preview.capPolicyPercent).toDecimalPlaces(2).toFixed(2),
        cap_warning: evaluation.preview.exceedsStatutoryCap,
        cap_override_note: input.capOverrideNote ?? null,
        reason: input.reason,
        status: initialStatus,
        created_by: callerUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'status'])
      .executeTakeFirstOrThrow();

    await ctx.trx
      .insertInto('ludy_hr.salary_advance_installment')
      .values(
        schedule.map((row) => ({
          org_id: ctx.orgId,
          legal_entity_id: record.legal_entity_id,
          request_id: inserted.id,
          employee_id: emp.id,
          installment_no: row.installmentNo,
          month: row.month,
          amount: row.amount,
          status: 'scheduled',
          created_by: callerUserId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })),
      )
      .execute();

    await ctx.emit('hr.approval.waiting', {
      requestKind: 'salary_advance',
      requestId: inserted.id,
      legalEntityId: record.legal_entity_id,
    });

    ctx.audit({
      requestId: inserted.id,
      employeeId: emp.id,
      month: input.month,
      status: inserted.status,
      installmentMonths: schedule.length,
      advanceReasonKind,
    });
    return {
      requestId: inserted.id,
      status: inserted.status,
      capWarning: evaluation.preview.exceedsStatutoryCap,
      installmentMonths: schedule.length,
    };
  },
});

export const selfSalaryAdvanceCancel = defineCommand({
  name: 'hr.self.salary_advance.cancel',
  input: zHrAdvanceRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: { requestId: string }) => ({ type: 'hr.salary_advance_request', id: input.requestId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'salary_advance_request', ['status', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'salary_advance_installment', ['status', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<HrAdvanceActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    await lockEmployeeErasure(ctx.trx, ctx.orgId, emp.id);
    const existing = await ctx.trx
      .selectFrom('ludy_hr.salary_advance_request')
      .select(['id', 'employee_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .where('employee_id', '=', emp.id)
      .executeTakeFirst();
    if (!existing) throw advanceNotFound();
    if (existing.status !== 'pending_l1' && existing.status !== 'pending_final') {
      throw invalidAdvanceState('Chỉ hủy được đơn tạm ứng đang chờ duyệt');
    }

    const updated = await ctx.trx
      .updateTable('ludy_hr.salary_advance_request')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .where('employee_id', '=', emp.id)
      .where('status', 'in', ['pending_l1', 'pending_final'])
      .returning('id')
      .executeTakeFirst();
    if (!updated) throw invalidAdvanceState('Trạng thái đơn tạm ứng đã thay đổi, vui lòng thử lại');

    await ctx.trx
      .updateTable('ludy_hr.salary_advance_installment')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('request_id', '=', input.requestId)
      .where('status', '=', 'scheduled')
      .execute();

    ctx.audit({ requestId: input.requestId, employeeId: emp.id, status: 'cancelled' });
    return { requestId: input.requestId, status: 'cancelled' };
  },
});

export const selfSalaryAdvanceList = defineQuery({
  name: 'hr.self.salary_advance.list',
  input: zHrSelfAdvanceList,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<HrSelfAdvanceListResult> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    const role = requireStage6bRole(ctx.role);
    const soleOwnerOpc = await isSoleOwnerOrg(ctx.trx, ctx.orgId, callerUserId, role);
    const managedDepts = await loadManagedDepartmentSet(ctx.trx, ctx.orgId, callerUserId);
    const managedDeptIds = new Set(managedDepts.map((d) => d.id));

    const lockedMonths = emp ? await loadLockedPayrollMonths(ctx.trx, ctx.orgId, emp.legal_entity_id) : [];
    const lockedMonthSet = new Set(lockedMonths);

    let ownRows: (RawAdvanceRow & { department_name: string | null })[] = [];
    if (emp) {
      let q = ctx.trx
        .selectFrom('ludy_hr.salary_advance_request as r')
        .leftJoin('ludy_hr.department as d', (j) => j.onRef('d.org_id', '=', 'r.org_id').onRef('d.id', '=', 'r.department_id'))
        .select([
          'r.id', 'r.legal_entity_id', 'r.employee_id',
          'r.department_id', 'd.name as department_name', 'r.month', 'r.amount',
          'r.installment_months', 'r.advance_reason_kind', 'r.cap_policy_percent', 'r.cap_warning', 'r.cap_override_note',
          'r.reason', 'r.status',
          'r.l1_approver_user_id', 'r.l1_acted_at', 'r.final_acted_by', 'r.final_acted_at',
          'r.decision_note', 'r.payroll_run_id', 'r.created_by', 'r.created_at', 'r.updated_at',
        ])
        .where('r.org_id', '=', ctx.orgId)
        .where('r.employee_id', '=', emp.id);
      if (input.status) q = q.where('r.status', '=', input.status);
      if (input.month) q = q.where('r.month', '=', input.month);
      ownRows = (await q.orderBy('r.created_at', 'desc').limit(input.limit).execute()).map((row) => ({
        ...row,
        employee_name: emp.display_name,
        advance_reason_kind: row.advance_reason_kind as HrSalaryAdvanceReasonKind,
      }));
    }

    let l1Rows: RawAdvanceRow[] = [];
    const lockedMonthsByEntity = new Map<string, ReadonlySet<string>>();
    if (emp) lockedMonthsByEntity.set(emp.legal_entity_id, lockedMonthSet);
    if (managedDepts.length > 0) {
      let l1q = ctx.trx
        .selectFrom('ludy_hr.salary_advance_request as r')
        .leftJoin('ludy_hr.department as d', (j) => j.onRef('d.org_id', '=', 'r.org_id').onRef('d.id', '=', 'r.department_id'))
        .select([
          'r.id', 'r.legal_entity_id', 'r.employee_id',
          sql<string | null>`ludy_hr.hr_stage6b_request_employee_name(r.org_id, 'salary_advance', r.id)`.as('employee_name'),
          'r.department_id', 'd.name as department_name', 'r.month', 'r.amount',
          'r.installment_months', 'r.advance_reason_kind', 'r.cap_policy_percent', 'r.cap_warning', 'r.cap_override_note',
          'r.reason', 'r.status',
          'r.l1_approver_user_id', 'r.l1_acted_at', 'r.final_acted_by', 'r.final_acted_at',
          'r.decision_note', 'r.payroll_run_id',
          'r.created_by', 'r.created_at', 'r.updated_at',
        ])
        .where('r.org_id', '=', ctx.orgId)
        .where('r.status', '=', 'pending_l1')
        .where('r.department_id', 'in', [...managedDeptIds]);
      if (emp) l1q = l1q.where('r.employee_id', '!=', emp.id);
      if (input.month) l1q = l1q.where('r.month', '=', input.month);
      l1Rows = (await l1q.orderBy('r.created_at', 'asc').limit(input.limit).execute()).map((row) => ({
        ...row,
        advance_reason_kind: row.advance_reason_kind as HrSalaryAdvanceReasonKind,
      }));
      for (const leId of new Set(l1Rows.map((row) => row.legal_entity_id))) {
        if (!lockedMonthsByEntity.has(leId)) {
          lockedMonthsByEntity.set(leId, new Set(await loadLockedPayrollMonths(ctx.trx, ctx.orgId, leId)));
        }
      }
    }

    const allReqIds = [...new Set([...ownRows.map((r) => r.id), ...l1Rows.map((r) => r.id)])];
    const installmentsByReq = await loadInstallmentsByRequestId(ctx.trx, ctx.orgId, allReqIds);

    const items = ownRows.map((row) => {
      const insts = installmentsByReq.get(row.id) ?? [];
      const rowLocked = lockedMonthSet.has(row.month) || insts.some((i) => lockedMonthSet.has(i.month));
      return mapAdvanceView(
        { ...row, payroll_run_locked: rowLocked },
        {
          callerUserId,
          callerRole: role,
          callerEmployeeId: emp?.id ?? null,
          managedDeptIds,
          soleOwnerOpc,
          installments: insts,
        },
      );
    });

    const l1Queue = l1Rows.map((row) => {
      const entityLocked = lockedMonthsByEntity.get(row.legal_entity_id);
      const insts = installmentsByReq.get(row.id) ?? [];
      const rowLocked = Boolean(entityLocked?.has(row.month) || insts.some((i) => entityLocked?.has(i.month)));
      return mapAdvanceView(
        { ...row, payroll_run_locked: rowLocked },
        {
          callerUserId,
          callerRole: role,
          callerEmployeeId: emp?.id ?? null,
          managedDeptIds,
          soleOwnerOpc,
          installments: insts,
        },
      );
    });

    return {
      employeeId: emp?.id ?? null,
      employeeName: emp?.display_name ?? null,
      departmentId: emp?.department_id ?? null,
      lockedMonths,
      items,
      l1Queue,
    };
  },
});

export const salaryAdvanceList = defineQuery({
  name: 'hr.salary_advance.list',
  input: zHrAdvanceList,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrAdvanceRequestView[]> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
    const soleOwnerOpc = await isSoleOwnerOrg(ctx.trx, ctx.orgId, callerUserId, role);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    const managedDepts = await loadManagedDepartmentSet(ctx.trx, ctx.orgId, callerUserId);
    const managedDeptIds = new Set(managedDepts.map((d) => d.id));

    let q = ctx.trx
      .selectFrom('ludy_hr.salary_advance_request as r')
      .leftJoin('ludy_hr.payroll_employee as e', (j) => j.onRef('e.org_id', '=', 'r.org_id').onRef('e.id', '=', 'r.employee_id'))
      .leftJoin('ludy_hr.department as d', (j) => j.onRef('d.org_id', '=', 'r.org_id').onRef('d.id', '=', 'r.department_id'))
      .select([
        'r.id', 'r.legal_entity_id', 'r.employee_id', 'e.display_name as employee_name',
        'r.department_id', 'd.name as department_name', 'r.month', 'r.amount',
        'r.installment_months', 'r.advance_reason_kind', 'r.cap_policy_percent', 'r.cap_warning', 'r.cap_override_note',
        'r.reason', 'r.status',
        'r.l1_approver_user_id', 'r.l1_acted_at', 'r.final_acted_by', 'r.final_acted_at',
        'r.decision_note', 'r.payroll_run_id',
        'r.created_by', 'r.created_at', 'r.updated_at',
      ])
      .where('r.org_id', '=', ctx.orgId);
    if (input.legalEntityId) q = q.where('r.legal_entity_id', '=', input.legalEntityId);
    if (input.status) q = q.where('r.status', '=', input.status);
    if (input.month) q = q.where('r.month', '=', input.month);
    const rows = (await q.orderBy('r.created_at', 'desc').limit(input.limit).execute()).map((row) => ({
      ...row,
      advance_reason_kind: row.advance_reason_kind as HrSalaryAdvanceReasonKind,
    }));

    const [deptMeta, installmentsByReq] = await Promise.all([
      loadDepartmentNameMap(
        ctx.trx,
        ctx.orgId,
        [...new Set(rows.map((r) => r.department_id).filter((v): v is string => v !== null))],
      ),
      loadInstallmentsByRequestId(ctx.trx, ctx.orgId, rows.map((r) => r.id)),
    ]);

    const lockedMonthsByEntity = new Map<string, Set<string>>();
    for (const leId of new Set(rows.map((row) => row.legal_entity_id))) {
      lockedMonthsByEntity.set(leId, new Set(await loadLockedPayrollMonths(ctx.trx, ctx.orgId, leId)));
    }

    return rows.map((row) => {
      const installments = installmentsByReq.get(row.id) ?? [];
      const entityLocked = lockedMonthsByEntity.get(row.legal_entity_id);
      const rowLocked = Boolean(entityLocked?.has(row.month) || installments.some((i) => entityLocked?.has(i.month)));
      const view = mapAdvanceView(
        { ...row, payroll_run_locked: rowLocked },
        {
          callerUserId,
          callerRole: role,
          callerEmployeeId: emp?.id ?? null,
          managedDeptIds,
          soleOwnerOpc,
          installments,
        },
      );
      const dept = row.department_id ? deptMeta.get(row.department_id) : undefined;
      if (dept && dept.active && dept.managerUserId && dept.managerUserId !== callerUserId) {
        view.canApproveL1 = false;
      }
      return view;
    });
  },
});

export const salaryAdvanceApproveL1 = defineCommand({
  name: 'hr.salary_advance.approve_l1',
  input: zHrAdvanceDecide,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: { requestId: string }) => ({ type: 'hr.salary_advance_request', id: input.requestId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'salary_advance_request', [
      'status', 'l1_approver_user_id', 'l1_acted_at', 'decision_note', 'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrAdvanceActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const preRead = await ctx.trx
      .selectFrom('ludy_hr.salary_advance_request')
      .select(['id', 'legal_entity_id', 'employee_id', 'month'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .executeTakeFirst();
    if (!preRead) throw advanceNotFound();

    const instMonths = await ctx.trx
      .selectFrom('ludy_hr.salary_advance_installment')
      .select(['month'])
      .where('org_id', '=', ctx.orgId)
      .where('request_id', '=', input.requestId)
      .execute();
    const monthsToLock = [...new Set([preRead.month, ...instMonths.map((r) => r.month)])].sort();
    for (const m of monthsToLock) {
      await lockOvertimeRun(ctx.trx, ctx.orgId, preRead.legal_entity_id, m);
    }
    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.salary_advance_request')
      .select(['id', 'legal_entity_id', 'employee_id', 'department_id', 'month', 'status', 'created_by'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .executeTakeFirst();
    if (!existing) throw advanceNotFound();
    if (existing.status !== 'pending_l1') {
      throw invalidAdvanceState('Đơn tạm ứng không ở trạng thái chờ duyệt cấp 1');
    }
    for (const m of monthsToLock) {
      await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, existing.legal_entity_id, m);
    }

    const { role, selfApproved } = await assertStage6bL1Authority(ctx.trx, ctx.orgId, callerUserId, existing);
    const updated = await ctx.trx
      .updateTable('ludy_hr.salary_advance_request')
      .set({
        status: 'pending_final',
        l1_approver_user_id: callerUserId,
        l1_acted_at: ctx.now,
        ...(input.note !== undefined ? { decision_note: input.note } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .where('status', '=', 'pending_l1')
      .returning('id')
      .executeTakeFirst();
    if (!updated) throw invalidAdvanceState('Trạng thái đơn tạm ứng đã thay đổi, vui lòng thử lại');

    ctx.audit({ requestId: input.requestId, employeeId: existing.employee_id, status: 'pending_final', role, selfApproved });
    return { requestId: input.requestId, status: 'pending_final' };
  },
});

export const salaryAdvanceApproveFinal = defineCommand({
  name: 'hr.salary_advance.approve_final',
  input: zHrAdvanceDecide,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { requestId: string }) => ({ type: 'hr.salary_advance_request', id: input.requestId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'salary_advance_request', [
      'status', 'final_acted_by', 'final_acted_at', 'decision_note', 'payroll_run_id', 'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'salary_advance_installment', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_adjustment_item', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'business_trip_expense', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'staff_expense_claim', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_line', [...LINE_UPDATE_COLUMNS]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_run', ['updated_at']),
  ],
  handler: async (ctx, input): Promise<HrAdvanceActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
    const preRead = await ctx.trx
      .selectFrom('ludy_hr.salary_advance_request')
      .select(['id', 'legal_entity_id', 'employee_id', 'month'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .executeTakeFirst();
    if (!preRead) throw advanceNotFound();

    const instRows = await ctx.trx
      .selectFrom('ludy_hr.salary_advance_installment')
      .select(['month', 'amount'])
      .where('org_id', '=', ctx.orgId)
      .where('request_id', '=', input.requestId)
      .where('status', '=', 'scheduled')
      .orderBy('installment_no', 'asc')
      .execute();
    const monthsToLock = [...new Set([preRead.month, ...instRows.map((r) => r.month)])].sort();
    for (const m of monthsToLock) {
      await lockOvertimeRun(ctx.trx, ctx.orgId, preRead.legal_entity_id, m);
    }
    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.salary_advance_request')
      .select([
        'id',
        'legal_entity_id',
        'employee_id',
        'month',
        'amount',
        'installment_months',
        'advance_reason_kind',
        'status',
        'created_by',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .executeTakeFirst();
    if (!existing) throw advanceNotFound();
    if (existing.status !== 'pending_final') {
      throw invalidAdvanceState('Đơn tạm ứng phải qua bước chờ duyệt cuối (pending_final)');
    }

    const emp = await loadActiveEmployeeStatus(ctx.trx, ctx.orgId, existing.employee_id);
    if (!emp || emp.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã được xóa theo yêu cầu');
    }
    for (const m of monthsToLock) {
      await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, existing.legal_entity_id, m);
    }

    const reasonKind = (existing.advance_reason_kind ?? 'general') as HrSalaryAdvanceReasonKind;
    const evaluation = await evaluateSalaryAdvance(
      ctx.trx,
      ctx.orgId,
      { id: existing.employee_id, legal_entity_id: existing.legal_entity_id },
      {
        month: existing.month,
        amount: existing.amount,
        installmentMonths: Math.max(1, instRows.length > 0 ? instRows.length : existing.installment_months),
        advanceReasonKind: reasonKind,
        ...(instRows.length > 0 ? { installments: instRows } : {}),
      },
      { excludeRequestId: existing.id, callerUserId },
    );
    if (evaluation.preview.blockedByCap) {
      throw capExceededError(reasonKind, evaluation.preview.capPolicyPercent, evaluation.hasTerms);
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

    const updated = await ctx.trx
      .updateTable('ludy_hr.salary_advance_request')
      .set({
        status: 'approved',
        final_acted_by: callerUserId,
        final_acted_at: ctx.now,
        ...(input.note !== undefined ? { decision_note: input.note } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .where('status', '=', 'pending_final')
      .returning('id')
      .executeTakeFirst();
    if (!updated) throw invalidAdvanceState('Trạng thái đơn tạm ứng đã thay đổi, vui lòng thử lại');

    let anySynced = false;
    let skippedByManualOverride = false;
    const orderedMonths = [
      existing.month,
      ...monthsToLock.filter((m) => m !== existing.month),
    ];
    for (const targetMonth of orderedMonths) {
      const syncRes = await syncEmployeeDraftPayrollStage6b(
        ctx,
        existing.legal_entity_id,
        targetMonth,
        existing.employee_id,
      );
      if (syncRes.skippedFields.includes('advance')) {
        skippedByManualOverride = true;
      } else if (syncRes.syncedFields.includes('advance')) {
        anySynced = true;
      }
    }

    const payrollSynced = anySynced && !skippedByManualOverride;
    const payrollSyncSkippedReason = skippedByManualOverride ? ('manual_override' as const) : undefined;

    ctx.audit({
      requestId: input.requestId,
      employeeId: existing.employee_id,
      month: existing.month,
      status: 'approved',
      selfApproved,
      payrollSynced,
      ...(payrollSyncSkippedReason ? { payrollSyncSkippedReason } : {}),
    });
    return {
      requestId: input.requestId,
      status: 'approved',
      payrollSynced,
      ...(payrollSyncSkippedReason ? { payrollSyncSkippedReason } : {}),
    };
  },
});

export const salaryAdvanceReject = defineCommand({
  name: 'hr.salary_advance.reject',
  input: zHrAdvanceDecide,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: { requestId: string }) => ({ type: 'hr.salary_advance_request', id: input.requestId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'salary_advance_request', [
      'status', 'l1_approver_user_id', 'l1_acted_at', 'final_acted_by', 'final_acted_at', 'decision_note', 'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'salary_advance_installment', ['status', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<HrAdvanceActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const preRead = await ctx.trx
      .selectFrom('ludy_hr.salary_advance_request')
      .select(['id', 'employee_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .executeTakeFirst();
    if (!preRead) throw advanceNotFound();

    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);
    const existing = await ctx.trx
      .selectFrom('ludy_hr.salary_advance_request')
      .select(['id', 'employee_id', 'department_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .executeTakeFirst();
    if (!existing) throw advanceNotFound();
    if (existing.status !== 'pending_l1' && existing.status !== 'pending_final') {
      throw invalidAdvanceState('Chỉ từ chối được đơn tạm ứng đang chờ duyệt');
    }

    const role = await assertStage6bRejectAuthority(ctx.trx, ctx.orgId, callerUserId, existing);
    const isAdminOrOwner = role === 'owner' || role === 'admin';
    const updated = await ctx.trx
      .updateTable('ludy_hr.salary_advance_request')
      .set({
        status: 'rejected',
        ...(isAdminOrOwner
          ? { final_acted_by: callerUserId, final_acted_at: ctx.now }
          : { l1_approver_user_id: callerUserId, l1_acted_at: ctx.now }),
        ...(input.note !== undefined ? { decision_note: input.note } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .where('status', 'in', ['pending_l1', 'pending_final'])
      .returning('id')
      .executeTakeFirst();
    if (!updated) throw invalidAdvanceState('Trạng thái đơn tạm ứng đã thay đổi, vui lòng thử lại');

    await ctx.trx
      .updateTable('ludy_hr.salary_advance_installment')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('request_id', '=', input.requestId)
      .where('status', '=', 'scheduled')
      .execute();

    ctx.audit({ requestId: input.requestId, employeeId: existing.employee_id, status: 'rejected' });
    return { requestId: input.requestId, status: 'rejected' };
  },
});

export const hrSalaryAdvanceCommands = [
  selfSalaryAdvanceSubmit,
  selfSalaryAdvanceCancel,
  salaryAdvanceApproveL1,
  salaryAdvanceApproveFinal,
  salaryAdvanceReject,
  salaryAdvanceSettingsSet,
];
export const hrSalaryAdvanceQueries = [
  selfSalaryAdvanceList,
  selfSalaryAdvancePreview,
  selfSalaryAdvanceAiSource,
  salaryAdvanceList,
  salaryAdvanceSettingsGet,
];
