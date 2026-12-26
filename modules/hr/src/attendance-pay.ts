// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 39A Slice 2 (#10360, docs/plan/payroll.md section 38):
// Attendance-driven payroll preview (`hr.payroll.attendance_pay.preview`),
// draft payroll sync (`hr.payroll.run.sync_attendance_pay`), and employee self-service
// month-to-date Chuyen can & per-worked-day allowance progress (`hr.self.attendance_pay.get`).
//
// Zero raw VND amounts ever enter `ctx.audit`. All monetary and day arithmetic uses
// `decimal.js` (`@ludy/l10n-vn`), never JS floating-point numbers.
import {
  PAYROLL_RULES,
  calculatePerWorkedDayAllowance,
  evaluateAttendanceBonusPolicy,
  formatPayrollAmount,
  money,
  payrollCurrencyMinorUnits,
  resolveRecurringAllowanceCap,
  toMoney,
  type AllowanceExemptionCode,
} from '@ludy/l10n-vn';
import {
  HR_DEFAULT_WORKING_DAYS,
  resolveEffectiveDayKind,
  tableWrite,
  vietnamToday,
  zHrAttendancePayPreviewAsk,
  zHrAttendancePayPreviewResult,
  zHrPayrollInputs,
  zHrRunSyncAttendancePay,
  zHrRunSyncAttendancePayResult,
  zHrSelfAttendancePayAsk,
  zHrSelfAttendancePayResult,
  type HrAttendanceBonusPolicyScope,
  type HrAttendancePayDeterministicCheck,
  type HrAttendancePayPerDayAllowanceItem,
  type HrAttendancePayPreviewAsk,
  type HrAttendancePayPreviewResult,
  type HrAttendancePayPreviewRow,
  type HrPayrollInputs,
  type HrRunStatus,
  type HrRunSyncAttendancePay,
  type HrRunSyncAttendancePayResult,
  type HrSelfAttendancePayAsk,
  type HrSelfAttendancePayResult,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type QueryContext,
} from '@ludy/kernel-runtime';
import {
  HALF_DAY_THRESHOLD_MINUTES,
  computeMonthlyTimesheetSnapshots,
  type MonthlyEmployeeSnapshotMetrics,
} from './attendance.ts';
import { materializeDraftBranchAllocations } from './branch-payroll-cost.ts';
import { loadHolidayOverrides, orgIncludeVietnamHolidays } from './holidays.ts';
import { MANAGERS, userOf } from './employees.ts';
import { BRANCH_ALLOCATION_WRITE_COLUMNS, hrManifest } from './manifest.ts';
import { isoDate as iso, monthEnd, monthStart } from './payroll-dates.ts';
import {
  LINE_COLUMNS,
  LINE_UPDATE_COLUMNS,
  applyBatchLineUpdates,
  effectiveWorkedDaysForAllowances,
  figuresOf,
  loadActiveRecurringAllowancesByEmployee,
  loadGlobalRulesForRun,
  rulesForEmployee,
  loadRun,
  loadRunMeta,
  lockOvertimeRun,
  notDraft,
  parseInputs,
  peopleOf,
} from './payroll-run.ts';
import { STAFF_ROLES, resolveSelfEmployee, selfNotLinked } from './self-helpers.ts';
import {
  computeShiftAdherence,
  toShiftTemplateWindow,
  type ShiftTemplateWindow,
} from './shifts.ts';

export interface AttendanceBonusPolicyRow {
  id: string;
  name: string;
  bonus_amount: string;
  max_late_count: number;
  max_early_leave_count: number;
  max_unpaid_leave_days: string;
  min_worked_days: string | null;
  allow_missing_checkout: boolean;
  work_location_id: string | null;
  department_id: string | null;
  active: boolean;
  effective_from: Date | string | null;
  effective_to: Date | string | null;
}

/**
 * Resolves the single highest-specificity active attendance bonus policy for an employee in a month.
 * Priority order: branch+department > branch > department > org-wide default.
 */
export function resolveEffectiveAttendanceBonusPolicy(
  policies: readonly AttendanceBonusPolicyRow[],
  homeLocationId: string | null,
  departmentId: string | null,
  month: string,
): { policy: AttendanceBonusPolicyRow; scope: HrAttendanceBonusPolicyScope } | null {
  const start = monthStart(month);
  const end = monthEnd(month);
  const active = policies.filter((p) => {
    if (!p.active) return false;
    if (p.effective_from !== null && iso(p.effective_from) > end) return false;
    if (p.effective_to !== null && iso(p.effective_to) < start) return false;
    return true;
  });

  if (homeLocationId !== null && departmentId !== null) {
    const branchDept = active.find(
      (p) => p.work_location_id === homeLocationId && p.department_id === departmentId,
    );
    if (branchDept) return { policy: branchDept, scope: 'branch_department' };
  }
  if (homeLocationId !== null) {
    const branch = active.find(
      (p) => p.work_location_id === homeLocationId && p.department_id === null,
    );
    if (branch) return { policy: branch, scope: 'branch' };
  }
  if (departmentId !== null) {
    const dept = active.find(
      (p) => p.work_location_id === null && p.department_id === departmentId,
    );
    if (dept) return { policy: dept, scope: 'department' };
  }
  const orgDefault = active.find(
    (p) => p.work_location_id === null && p.department_id === null,
  );
  if (orgDefault) return { policy: orgDefault, scope: 'org_default' };
  return null;
}

interface RawPerDayAllowanceRow {
  id: string;
  employee_id: string;
  code: AllowanceExemptionCode;
  label: string;
  amount: string;
  tax_exempt_amount: string;
  prorate_cap_days: string | null;
  effective_from: Date | string | null;
  effective_to: Date | string | null;
}

function evaluatePerDayAllowancesForEmployee(
  rawRows: readonly RawPerDayAllowanceRow[],
  workedDays: string,
  month: string,
  minorUnits = 0,
  skipStatutoryCap = false,
): {
  items: HrAttendancePayPerDayAllowanceItem[];
  totalAmount: string;
  totalTaxExempt: string;
  totalTaxable: string;
  mealCapExceeded: boolean;
} {
  const start = monthStart(month);
  const end = monthEnd(month);
  const items: HrAttendancePayPerDayAllowanceItem[] = [];
  let totalAmount = money('0');
  let totalTaxExempt = money('0');
  let totalTaxable = money('0');
  let mealCapExceeded = false;
  const fmtAmt = (v: ReturnType<typeof money>) =>
    minorUnits > 0 ? formatPayrollAmount(v, minorUnits) : toMoney(v);

  for (const row of rawRows) {
    if (row.effective_from !== null && iso(row.effective_from) > end) continue;
    if (row.effective_to !== null && iso(row.effective_to) < start) continue;

    const calc = calculatePerWorkedDayAllowance({
      code: row.code,
      dailyRate: row.amount,
      dailyTaxExemptRate: skipStatutoryCap ? '0' : row.tax_exempt_amount,
      workedDays,
      prorateCapDays: row.prorate_cap_days,
      month,
      minorUnits,
    });

    const itemTaxExempt = skipStatutoryCap ? '0' : calc.taxExemptAmount;
    const itemTaxable = skipStatutoryCap ? calc.amount : calc.taxableAmount;
    const itemCapLimit = skipStatutoryCap ? null : money(calc.capLimit).gt(0) ? calc.capLimit : null;
    const itemCapExceeded = skipStatutoryCap ? false : calc.capExceeded;

    totalAmount = totalAmount.plus(calc.amount);
    totalTaxExempt = totalTaxExempt.plus(itemTaxExempt);
    totalTaxable = totalTaxable.plus(itemTaxable);
    if (!skipStatutoryCap && row.code === 'lunch' && calc.capExceeded) {
      mealCapExceeded = true;
    }

    items.push({
      allowanceId: row.id,
      code: row.code,
      label: row.label,
      dailyRate: calc.dailyRate,
      prorateCapDays: calc.prorateCapDays,
      effectiveDays: calc.effectiveDays,
      capped: calc.capped,
      amount: calc.amount,
      taxExemptAmount: itemTaxExempt,
      taxableAmount: itemTaxable,
      capLimit: itemCapLimit,
      capExceeded: itemCapExceeded,
    });
  }

  return {
    items,
    totalAmount: fmtAmt(totalAmount),
    totalTaxExempt: fmtAmt(totalTaxExempt),
    totalTaxable: fmtAmt(totalTaxable),
    mealCapExceeded,
  };
}

function currentPerDayAllowanceSum(inputs: HrPayrollInputs, minorUnits = 0): string {
  let total = money('0');
  for (const a of inputs.allowances) {
    if (a.calcBasis === 'per_worked_day') {
      total = total.plus(money(a.amount));
    }
  }
  return minorUnits > 0
    ? formatPayrollAmount(total, minorUnits)
    : toMoney(total.toDecimalPlaces(0));
}

function isAllowancesManualOverride(existing: HrPayrollInputs): boolean {
  return (
    existing.allowancesFromCatalog === false ||
    (existing.allowancesFromCatalog == null && existing.allowances.length > 0)
  );
}

function isAttendanceBonusManualOverride(existing: HrPayrollInputs): boolean {
  return (
    existing.attendanceBonusFromPolicy === false ||
    (existing.attendanceBonusFromPolicy == null && !money(existing.attendanceBonus ?? '0').isZero())
  );
}

export async function computeRunAttendancePayPreviewData(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  runId: string,
): Promise<{
  run: { id: string; legal_entity_id: string; month: string; status: HrRunStatus; working_days: string };
  preview: HrAttendancePayPreviewResult;
  workedDaysByEmployee: Map<string, string>;
  computedBonusByLineId: Map<string, string>;
  empIdsWithLogs: Set<string>;
}> {
  const runRow = await ctx.trx
    .selectFrom('ludy_hr.payroll_run')
    .select(['id', 'legal_entity_id', 'month', 'status', 'working_days', 'currency', 'localization_pack'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', runId)
    .executeTakeFirst();
  if (!runRow) {
    throw new DomainError('HR_RUN_NOT_FOUND', 404, 'Không tìm thấy bảng lương này');
  }
  const run = {
    id: runRow.id,
    legal_entity_id: runRow.legal_entity_id,
    month: runRow.month,
    status: runRow.status as HrRunStatus,
    working_days: runRow.working_days,
  };

  const payLines = await ctx.trx
    .selectFrom('ludy_hr.payroll_line')
    .select(['id', 'employee_id', 'inputs'])
    .where('org_id', '=', ctx.orgId)
    .where('run_id', '=', run.id)
    .where('kind', '=', 'pay')
    .orderBy('employee_id', 'asc')
    .execute();

  const empIds = [...new Set(payLines.map((l) => l.employee_id))];
  const monthStartDate = monthStart(run.month);
  const monthEndDate = monthEnd(run.month);
  const [empRows, deptRows, locRows, policyRows, perDayRows, loggedEmpRows, snapshots] =
    empIds.length === 0
      ? [[], [], [], [], [], [] as Array<{ employee_id: string }>, [] as MonthlyEmployeeSnapshotMetrics[]]
      : await Promise.all([
          ctx.trx
            .selectFrom('ludy_hr.payroll_employee')
            .select(['id', 'display_name', 'department_id', 'home_location_id'])
            .where('org_id', '=', ctx.orgId)
            .where('legal_entity_id', '=', run.legal_entity_id)
            .where('id', 'in', empIds)
            .execute(),
          ctx.trx
            .selectFrom('ludy_hr.department')
            .select(['id', 'name'])
            .where('org_id', '=', ctx.orgId)
            .where('legal_entity_id', '=', run.legal_entity_id)
            .execute(),
          ctx.trx
            .selectFrom('ludy_hr.work_location')
            .select(['id', 'name'])
            .where('org_id', '=', ctx.orgId)
            .where('legal_entity_id', '=', run.legal_entity_id)
            .execute(),
          ctx.trx
            .selectFrom('ludy_hr.attendance_bonus_policy')
            .select([
              'id',
              'name',
              'bonus_amount',
              'max_late_count',
              'max_early_leave_count',
              'max_unpaid_leave_days',
              'min_worked_days',
              'allow_missing_checkout',
              'work_location_id',
              'department_id',
              'active',
              'effective_from',
              'effective_to',
            ])
            .where('org_id', '=', ctx.orgId)
            .where('legal_entity_id', '=', run.legal_entity_id)
            .where('active', '=', true)
            .orderBy('created_at', 'asc')
            .orderBy('id', 'asc')
            .execute(),
          ctx.trx
            .selectFrom('ludy_hr.recurring_allowance')
            .select([
              'id',
              'employee_id',
              'code',
              'label',
              'amount',
              'tax_exempt_amount',
              'prorate_cap_days',
              'effective_from',
              'effective_to',
            ])
            .where('org_id', '=', ctx.orgId)
            .where('legal_entity_id', '=', run.legal_entity_id)
            .where('employee_id', 'in', empIds)
            .where('active', '=', true)
            .where('calc_basis', '=', 'per_worked_day')
            .orderBy('created_at', 'asc')
            .orderBy('id', 'asc')
            .execute(),
          ctx.trx
            .selectFrom('ludy_hr.attendance_log')
            .select(['employee_id'])
            .distinct()
            .where('org_id', '=', ctx.orgId)
            .where('legal_entity_id', '=', run.legal_entity_id)
            .where('employee_id', 'in', empIds)
            .where('work_date', '>=', monthStartDate)
            .where('work_date', '<=', monthEndDate)
            .execute(),
          computeMonthlyTimesheetSnapshots(ctx.trx, {
            orgId: ctx.orgId,
            legalEntityId: run.legal_entity_id,
            month: run.month,
            employeeIds: empIds,
          }),
        ]);

  const empById = new Map(empRows.map((e) => [e.id, e]));
  const deptNameById = new Map(deptRows.map((d) => [d.id, d.name]));
  const locNameById = new Map(locRows.map((l) => [l.id, l.name]));
  const empIdsWithLogs = new Set(loggedEmpRows.map((r) => r.employee_id));
  const snapshotByEmp = new Map(snapshots.map((s) => [s.employeeId, s]));
  const perDayByEmp = new Map<string, RawPerDayAllowanceRow[]>();
  for (const r of perDayRows) {
    const list = perDayByEmp.get(r.employee_id) ?? [];
    list.push({
      id: r.id,
      employee_id: r.employee_id,
      code: r.code as AllowanceExemptionCode,
      label: r.label,
      amount: r.amount,
      tax_exempt_amount: r.tax_exempt_amount,
      prorate_cap_days: r.prorate_cap_days,
      effective_from: r.effective_from,
      effective_to: r.effective_to,
    });
    perDayByEmp.set(r.employee_id, list);
  }

  const workedDaysByEmployee = new Map<string, string>();
  const computedBonusByLineId = new Map<string, string>();

  let qualifiedCount = 0;
  let forfeitedCount = 0;
  let nearMissCount = 0;
  let manualOverrideCount = 0;
  let mealPitCapExceededCount = 0;
  let changedLineCount = 0;
  let computedBonusTotal = money('0');
  let currentBonusTotal = money('0');
  let computedPerDayTotal = money('0');
  let computedPerDayExemptTotal = money('0');
  let computedPerDayTaxableTotal = money('0');
  let currentPerDayTotal = money('0');

  const nearMissAliases: string[] = [];
  const mealCapAliases: string[] = [];

  const rows: HrAttendancePayPreviewRow[] = payLines.map((line, index) => {
    const emp = empById.get(line.employee_id);
    const existing = parseInputs(line.inputs);
    // Treat an employee with zero attendance_log rows in the month as having no attendance snapshot:
    // fall back to standard/existing worked days and never zero out per-day allowances or award a phantom bonus.
    const hasLogs = empIdsWithLogs.has(line.employee_id);
    const snap = hasLogs ? snapshotByEmp.get(line.employee_id) : undefined;

    const standardDays = snap?.standardDays ?? money(run.working_days).toDecimalPlaces(2).toFixed(2);
    const workedDays =
      snap?.workedDays ??
      money(
        effectiveWorkedDaysForAllowances(run.working_days, {
          ...existing,
          attendanceWorkedDays: null,
        }),
      )
        .toDecimalPlaces(2)
        .toFixed(2);
    const lateCount = snap?.lateCount ?? 0;
    const earlyLeaveCount = snap?.earlyLeaveCount ?? 0;
    const unpaidLeaveDays =
      snap?.unpaidDays ?? money(existing.unpaidLeaveDays).toDecimalPlaces(2).toFixed(2);
    const missingCheckoutCount = snap?.missingCheckoutCount ?? 0;

    if (hasLogs && snap) {
      workedDaysByEmployee.set(line.employee_id, workedDays);
    }

    const homeLocationId = emp?.home_location_id ?? null;
    const departmentId = emp?.department_id ?? null;
    const resolved = resolveEffectiveAttendanceBonusPolicy(
      policyRows as AttendanceBonusPolicyRow[],
      homeLocationId,
      departmentId,
      run.month,
    );

    const runMinorUnits = payrollCurrencyMinorUnits(runRow.currency);
    const fmtRunAmt = (v: ReturnType<typeof money>) =>
      runMinorUnits > 0 ? formatPayrollAmount(v, runMinorUnits) : toMoney(v);
    let qualified = false;
    let nearMiss = false;
    let nearMissReason: string | null = null;
    let failedReasons: string[] = [];
    let computedAttendanceBonus = '0';

    if (resolved && hasLogs && snap) {
      const evaluation = evaluateAttendanceBonusPolicy(
        {
          bonusAmount: resolved.policy.bonus_amount,
          maxLateCount: resolved.policy.max_late_count,
          maxEarlyLeaveCount: resolved.policy.max_early_leave_count,
          maxUnpaidLeaveDays: resolved.policy.max_unpaid_leave_days,
          minWorkedDays: resolved.policy.min_worked_days,
          allowMissingCheckout: resolved.policy.allow_missing_checkout,
          minorUnits: runMinorUnits,
        },
        {
          lateCount,
          earlyLeaveCount,
          unpaidLeaveDays,
          workedDays,
          missingCheckoutCount,
        },
      );
      qualified = evaluation.qualified;
      nearMiss = evaluation.nearMiss;
      nearMissReason = evaluation.nearMissReason;
      failedReasons = evaluation.failedReasons;
      computedAttendanceBonus = evaluation.awardedAmount;

      if (qualified) qualifiedCount += 1;
      else forfeitedCount += 1;
      if (nearMiss) {
        nearMissCount += 1;
        nearMissAliases.push(`E${index + 1}`);
      }
      computedBonusByLineId.set(line.id, computedAttendanceBonus);
    }

    const currentAttendanceBonus = fmtRunAmt(money(existing.attendanceBonus ?? '0').toDecimalPlaces(runMinorUnits));
    const attendanceBonusDiff = fmtRunAmt(
      money(computedAttendanceBonus).minus(money(currentAttendanceBonus)),
    );
    const attendanceBonusManualOverride = isAttendanceBonusManualOverride(existing);

    const perDayEval = evaluatePerDayAllowancesForEmployee(
      perDayByEmp.get(line.employee_id) ?? [],
      workedDays,
      run.month,
      runMinorUnits,
      runRow.localization_pack === 'global',
    );
    const currentPerDay = currentPerDayAllowanceSum(existing, runMinorUnits);
    const perDayDiff = fmtRunAmt(money(perDayEval.totalAmount).minus(money(currentPerDay)));
    const allowancesManualOverride = isAllowancesManualOverride(existing);

    if (attendanceBonusManualOverride || allowancesManualOverride) {
      manualOverrideCount += 1;
    }
    if (perDayEval.mealCapExceeded) {
      mealPitCapExceededCount += 1;
      mealCapAliases.push(`E${index + 1}`);
    }

    const hasDiff = !money(attendanceBonusDiff).isZero() || !money(perDayDiff).isZero();
    if (hasDiff) changedLineCount += 1;

    computedBonusTotal = computedBonusTotal.plus(computedAttendanceBonus);
    currentBonusTotal = currentBonusTotal.plus(currentAttendanceBonus);
    computedPerDayTotal = computedPerDayTotal.plus(perDayEval.totalAmount);
    computedPerDayExemptTotal = computedPerDayExemptTotal.plus(perDayEval.totalTaxExempt);
    computedPerDayTaxableTotal = computedPerDayTaxableTotal.plus(perDayEval.totalTaxable);
    currentPerDayTotal = currentPerDayTotal.plus(currentPerDay);

    return {
      lineId: line.id,
      employeeId: line.employee_id,
      employeeName: emp?.display_name ?? line.employee_id,
      departmentId,
      departmentName: departmentId ? (deptNameById.get(departmentId) ?? null) : null,
      homeLocationId,
      homeLocationName: homeLocationId ? (locNameById.get(homeLocationId) ?? null) : null,
      standardDays,
      workedDays,
      lateCount,
      earlyLeaveCount,
      unpaidLeaveDays,
      missingCheckoutCount,
      policyId: resolved?.policy.id ?? null,
      policyName: resolved?.policy.name ?? null,
      policyScope: resolved?.scope ?? null,
      qualified,
      nearMiss,
      nearMissReason,
      failedReasons,
      computedAttendanceBonus,
      currentAttendanceBonus,
      attendanceBonusDiff,
      attendanceBonusManualOverride,
      perDayAllowances: perDayEval.items,
      computedPerDayAllowanceTotal: perDayEval.totalAmount,
      computedPerDayTaxExemptTotal: perDayEval.totalTaxExempt,
      computedPerDayTaxableTotal: perDayEval.totalTaxable,
      currentPerDayAllowanceTotal: currentPerDay,
      perDayAllowanceDiff: perDayDiff,
      allowancesManualOverride,
      mealPitCapExceeded: perDayEval.mealCapExceeded,
      hasDiff,
    };
  });

  const deterministicChecks: HrAttendancePayDeterministicCheck[] = [];
  if (nearMissCount > 0) {
    deterministicChecks.push({
      code: 'chuyen_can_near_miss',
      severity: 'warn',
      count: nearMissCount,
      aliases: nearMissAliases,
      summaryVi: `${nearMissCount} nhân sự suýt đạt thưởng Chuyên cần trong kỳ, cần HR rà soát chấm công trước khi đồng bộ.`,
      summaryEn: `${nearMissCount} employee(s) narrowly missed the attendance bonus threshold; HR should review attendance logs before syncing.`,
      llmCost: 0,
    });
  }
  if (mealPitCapExceededCount > 0) {
    deterministicChecks.push({
      code: 'meal_pit_cap_exceeded',
      severity: 'info',
      count: mealPitCapExceededCount,
      aliases: mealCapAliases,
      summaryVi: `${mealPitCapExceededCount} nhân sự có phụ cấp ăn trưa theo ngày công vượt trần miễn thuế TNCN 1.200.000 đồng/tháng.`,
      summaryEn: `${mealPitCapExceededCount} employee(s) exceeded the 1,200,000 VND/month PIT-exempt meal allowance cap.`,
      llmCost: 0,
    });
  }

  const preview = zHrAttendancePayPreviewResult.parse({
    runId: run.id,
    legalEntityId: run.legal_entity_id,
    month: run.month,
    runStatus: run.status,
    standardWorkingDays: run.working_days,
    llmCost: 0,
    rows,
    totals: {
      employeeCount: rows.length,
      qualifiedCount,
      forfeitedCount,
      nearMissCount,
      manualOverrideCount,
      mealPitCapExceededCount,
      changedLineCount,
      computedAttendanceBonusTotal: toMoney(computedBonusTotal),
      currentAttendanceBonusTotal: toMoney(currentBonusTotal),
      attendanceBonusDiffTotal: toMoney(computedBonusTotal.minus(currentBonusTotal)),
      computedPerDayAllowanceTotal: toMoney(computedPerDayTotal),
      computedPerDayTaxExemptTotal: toMoney(computedPerDayExemptTotal),
      computedPerDayTaxableTotal: toMoney(computedPerDayTaxableTotal),
      currentPerDayAllowanceTotal: toMoney(currentPerDayTotal),
      perDayAllowanceDiffTotal: toMoney(computedPerDayTotal.minus(currentPerDayTotal)),
    },
    deterministicChecks,
  });

  return { run, preview, workedDaysByEmployee, computedBonusByLineId, empIdsWithLogs };
}

/**
 * Lightweight count-only helper for `hr.today.actionFeed` (`chuyen-can-near-miss` watch).
 * Owner/admin only; returns strictly an integer count of near-miss employees in the active draft run (zero VND/PII).
 */
export async function computeNearMissCountForEntity(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  legalEntityId: string,
  month: string,
): Promise<number> {
  // Only scan attendance snapshots when both an active policy and an open draft payroll run exist.
  const [draftRun, policyRows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'currency'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('month', '=', month)
      .where('status', '=', 'draft')
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_hr.attendance_bonus_policy')
      .select([
        'id',
        'name',
        'bonus_amount',
        'max_late_count',
        'max_early_leave_count',
        'max_unpaid_leave_days',
        'min_worked_days',
        'allow_missing_checkout',
        'work_location_id',
        'department_id',
        'active',
        'effective_from',
        'effective_to',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('active', '=', true)
      .execute(),
  ]);
  if (!draftRun || policyRows.length === 0) return 0;

  const payLineEmps = await ctx.trx
    .selectFrom('ludy_hr.payroll_line')
    .select(['employee_id'])
    .where('org_id', '=', ctx.orgId)
    .where('run_id', '=', draftRun.id)
    .where('kind', '=', 'pay')
    .execute();
  const payEmpIds = [...new Set(payLineEmps.map((r) => r.employee_id))];
  if (payEmpIds.length === 0) return 0;

  const loggedRows = await ctx.trx
    .selectFrom('ludy_hr.attendance_log')
    .select(['employee_id'])
    .distinct()
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('employee_id', 'in', payEmpIds)
    .where('work_date', '>=', monthStart(month))
    .where('work_date', '<=', monthEnd(month))
    .execute();
  const loggedEmpIds = loggedRows.map((r) => r.employee_id);
  if (loggedEmpIds.length === 0) return 0;

  const [snapshots, empMetaRows] = await Promise.all([
    computeMonthlyTimesheetSnapshots(ctx.trx, {
      orgId: ctx.orgId,
      legalEntityId,
      month,
      employeeIds: loggedEmpIds,
    }),
    ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'home_location_id', 'department_id'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('id', 'in', loggedEmpIds)
      .execute(),
  ]);
  if (snapshots.length === 0) return 0;

  const metaByEmp = new Map(
    empMetaRows.map((e) => [
      e.id,
      { homeLocationId: e.home_location_id ?? null, departmentId: e.department_id ?? null },
    ]),
  );
  const draftMinorUnits = payrollCurrencyMinorUnits(draftRun.currency);
  let count = 0;
  for (const snap of snapshots) {
    const empMeta = metaByEmp.get(snap.employeeId);
    const resolved = resolveEffectiveAttendanceBonusPolicy(
      policyRows as AttendanceBonusPolicyRow[],
      empMeta?.homeLocationId ?? null,
      empMeta ? empMeta.departmentId : snap.departmentId,
      month,
    );
    if (!resolved) continue;
    const evaluation = evaluateAttendanceBonusPolicy(
      {
        bonusAmount: resolved.policy.bonus_amount,
        maxLateCount: resolved.policy.max_late_count,
        maxEarlyLeaveCount: resolved.policy.max_early_leave_count,
        maxUnpaidLeaveDays: resolved.policy.max_unpaid_leave_days,
        minWorkedDays: resolved.policy.min_worked_days,
        allowMissingCheckout: resolved.policy.allow_missing_checkout,
        minorUnits: draftMinorUnits,
      },
      {
        lateCount: snap.lateCount,
        earlyLeaveCount: snap.earlyLeaveCount,
        unpaidLeaveDays: snap.unpaidDays,
        workedDays: snap.workedDays,
        missingCheckoutCount: snap.missingCheckoutCount,
      },
    );
    if (evaluation.nearMiss) count += 1;
  }
  return count;
}

// -------------------------------------------------------------------------------------------------
// Queries & Commands
// -------------------------------------------------------------------------------------------------

export const hrPayrollAttendancePayPreview = defineQuery({
  name: 'hr.payroll.attendance_pay.preview',
  input: zHrAttendancePayPreviewAsk,
  access: MANAGERS,
  sensitive: true,
  target: (input: { runId: string }) => ({ type: 'hr.payroll_run', id: input.runId }),
  auditDetail: () => ({ scope: 'hr.payroll_attendance_pay_preview' }),
  handler: async (ctx, input: HrAttendancePayPreviewAsk): Promise<HrAttendancePayPreviewResult> => {
    userOf(ctx.actor);
    const parsed = zHrAttendancePayPreviewAsk.parse(input);
    const { preview } = await computeRunAttendancePayPreviewData(ctx, parsed.runId);
    return preview;
  },
});

export interface SyncAttendancePayCoreResult {
  runId: string;
  month: string;
  updatedLineCount: number;
  syncedAttendanceBonusLines: number;
  syncedPerDayAllowanceLines: number;
  skippedManualOverrideLines: number;
  branchAllocationCount: number;
  nearMissCount: number;
  hasAnySourceData: boolean;
}

interface AttendancePayLinePatch {
  nextAttendanceBonus: HrPayrollInputs['attendanceBonus'];
  nextAttendanceBonusFromPolicy: HrPayrollInputs['attendanceBonusFromPolicy'];
  nextAllowances: HrPayrollInputs['allowances'];
  nextAllowancesFromCatalog: HrPayrollInputs['allowancesFromCatalog'];
  nextAttendanceWorkedDays: HrPayrollInputs['attendanceWorkedDays'];
  bonusChanged: boolean;
  allowancesChanged: boolean;
  bonusSkipped: boolean;
  allowancesSkipped: boolean;
}

function computeAttendancePayLinePatch(args: {
  existing: HrPayrollInputs;
  hasSnapshot: boolean;
  workedDays: string | undefined;
  hasComputedBonus: boolean;
  computedBonus: string;
  catalogList: HrPayrollInputs['allowances'] | undefined;
  resetThis: boolean;
}): AttendancePayLinePatch {
  const { existing, hasSnapshot, workedDays, hasComputedBonus, computedBonus, catalogList, resetThis } = args;
  let nextAttendanceBonus = existing.attendanceBonus;
  let nextAttendanceBonusFromPolicy = existing.attendanceBonusFromPolicy;
  let bonusSkipped = false;
  const bonusManualOverride = isAttendanceBonusManualOverride(existing);
  if (hasComputedBonus) {
    if (!bonusManualOverride || resetThis) {
      nextAttendanceBonus = computedBonus;
      nextAttendanceBonusFromPolicy = true;
    } else {
      bonusSkipped = true;
    }
  } else if ((existing.attendanceBonusFromPolicy === true && !bonusManualOverride) || resetThis) {
    nextAttendanceBonus = '0';
    nextAttendanceBonusFromPolicy = true;
  }

  let nextAllowances = existing.allowances;
  let nextAllowancesFromCatalog = existing.allowancesFromCatalog;
  let nextAttendanceWorkedDays = existing.attendanceWorkedDays;
  let allowancesSkipped = false;
  if (hasSnapshot || existing.attendanceWorkedDays != null) {
    const hasPerDayCatalog =
      catalogList !== undefined && catalogList.some((a) => a.calcBasis === 'per_worked_day');
    const hadPerDayExisting = existing.allowances.some((a) => a.calcBasis === 'per_worked_day');
    const allowancesManualOverride = isAllowancesManualOverride(existing);

    if (!allowancesManualOverride || resetThis) {
      if (hasPerDayCatalog || hadPerDayExisting || existing.attendanceWorkedDays != null) {
        nextAllowances = catalogList ?? [];
        // Match Stage 8C (`syncStage8cPatch`): empty catalog clears `allowancesFromCatalog` to `undefined`
        // so repeated `sync_all` calls never flip-flop between Stage 8C and attendance-pay.
        nextAllowancesFromCatalog = nextAllowances.length > 0 ? true : undefined;
        nextAttendanceWorkedDays = hasSnapshot ? (workedDays ?? null) : null;
      }
    } else if (hasPerDayCatalog || hadPerDayExisting) {
      allowancesSkipped = true;
    }
  }

  const bonusChanged =
    nextAttendanceBonus !== existing.attendanceBonus ||
    nextAttendanceBonusFromPolicy !== existing.attendanceBonusFromPolicy;
  const allowancesChanged =
    nextAllowancesFromCatalog !== existing.allowancesFromCatalog ||
    nextAttendanceWorkedDays !== existing.attendanceWorkedDays ||
    JSON.stringify(nextAllowances) !== JSON.stringify(existing.allowances);

  return {
    nextAttendanceBonus,
    nextAttendanceBonusFromPolicy,
    nextAllowances,
    nextAllowancesFromCatalog,
    nextAttendanceWorkedDays,
    bonusChanged,
    allowancesChanged,
    bonusSkipped,
    allowancesSkipped,
  };
}

/**
 * Read-only counter of draft VN pay lines that `syncAttendancePayForDraftRunCore` would update
 * (excluding preserved manual overrides). Performs zero locks, zero writes, and zero PII unsealing.
 */
export async function countUnsyncedAttendancePayLinesCore(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  runId: string,
): Promise<number> {
  const payRun = await ctx.trx
    .selectFrom('ludy_hr.payroll_run')
    .select(['id', 'legal_entity_id', 'month', 'status', 'working_days', 'currency', 'localization_pack'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', runId)
    .executeTakeFirst();
  if (!payRun || payRun.status !== 'draft' || payRun.localization_pack === 'global') {
    return 0;
  }

  const [lines, people, previewData] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.payroll_line')
      .select(['id', 'employee_id', 'inputs'])
      .where('org_id', '=', ctx.orgId)
      .where('run_id', '=', payRun.id)
      .where('kind', '=', 'pay')
      .execute(),
    peopleOf(ctx, payRun.legal_entity_id, payRun.month).then(
      (list) => new Map(list.map((p) => [p.employeeId, p])),
    ),
    computeRunAttendancePayPreviewData(ctx, payRun.id),
  ]);
  if (lines.length === 0) return 0;

  const { workedDaysByEmployee, computedBonusByLineId } = previewData;
  const allowanceWorkedDays = new Map<string, string>(workedDaysByEmployee);
  const allowanceRefreshEmpIds: string[] = [];
  const seenRefreshEmp = new Set<string>();
  for (const line of lines) {
    const existingLine = parseInputs(line.inputs);
    const hasSnap = workedDaysByEmployee.has(line.employee_id);
    if (!hasSnap && existingLine.attendanceWorkedDays == null) continue;
    if (!seenRefreshEmp.has(line.employee_id)) {
      seenRefreshEmp.add(line.employee_id);
      allowanceRefreshEmpIds.push(line.employee_id);
    }
    if (!hasSnap) {
      allowanceWorkedDays.set(
        line.employee_id,
        effectiveWorkedDaysForAllowances(payRun.working_days, {
          ...existingLine,
          attendanceWorkedDays: null,
        }),
      );
    }
  }
  const catalogAllowancesByEmp =
    allowanceRefreshEmpIds.length === 0
      ? new Map<string, HrPayrollInputs['allowances']>()
      : await loadActiveRecurringAllowancesByEmployee(
          ctx,
          allowanceRefreshEmpIds,
          payRun.legal_entity_id,
          payRun.month,
          {
            defaultWorkingDays: payRun.working_days,
            workedDaysByEmployee: allowanceWorkedDays,
            currency: payRun.currency,
          },
        );

  let unsyncedCount = 0;
  for (const line of lines) {
    if (!people.has(line.employee_id)) continue;
    const patch = computeAttendancePayLinePatch({
      existing: parseInputs(line.inputs),
      hasSnapshot: workedDaysByEmployee.has(line.employee_id),
      workedDays: workedDaysByEmployee.get(line.employee_id),
      hasComputedBonus: computedBonusByLineId.has(line.id),
      computedBonus: computedBonusByLineId.get(line.id) ?? '0',
      catalogList: catalogAllowancesByEmp.get(line.employee_id),
      resetThis: false,
    });
    if (patch.bonusChanged || patch.allowancesChanged) {
      unsyncedCount += 1;
    }
  }
  return unsyncedCount;
}

export async function syncAttendancePayForDraftRunCore(
  ctx: Parameters<typeof applyBatchLineUpdates>[0],
  runId: string,
  options?: { resetManualOverridesForLineId?: string | undefined; skipLock?: boolean | undefined },
): Promise<SyncAttendancePayCoreResult> {
  if (!options?.skipLock) {
    const meta = await loadRunMeta(ctx, runId);
    await lockOvertimeRun(ctx.trx, ctx.orgId, meta.legal_entity_id, meta.month);
  }
  const payRun = await loadRun(ctx, runId);
  if (payRun.status !== 'draft') throw notDraft();

  // Lock draft pay lines FOR UPDATE before reading preview data to eliminate TOCTOU races.
  const [lines, people] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.payroll_line')
      .select(LINE_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('run_id', '=', payRun.id)
      .where('kind', '=', 'pay')
      .forUpdate()
      .execute(),
    peopleOf(ctx, payRun.legal_entity_id, payRun.month).then(
      (list) => new Map(list.map((p) => [p.employeeId, p])),
    ),
  ]);

  if (options?.resetManualOverridesForLineId !== undefined) {
    const targetLine = lines.find((l) => l.id === options.resetManualOverridesForLineId);
    if (!targetLine) {
      throw new DomainError('HR_LINE_NOT_FOUND', 404, 'Không tìm thấy dòng lương này');
    }
    if (!people.has(targetLine.employee_id)) {
      throw new DomainError(
        'HR_RUN_STALE',
        409,
        'Nhân sự của dòng lương này không còn nằm trong kỳ tính lương; hãy tính lại bảng lương trước',
      );
    }
  }

  const { preview, workedDaysByEmployee, computedBonusByLineId } =
    await computeRunAttendancePayPreviewData(ctx, payRun.id);

  const allowanceWorkedDays = new Map<string, string>(workedDaysByEmployee);
  const allowanceRefreshEmpIds: string[] = [];
  const seenRefreshEmp = new Set<string>();
  for (const line of lines) {
    const existingLine = parseInputs(line.inputs);
    const hasSnap = workedDaysByEmployee.has(line.employee_id);
    if (!hasSnap && existingLine.attendanceWorkedDays == null) continue;
    if (!seenRefreshEmp.has(line.employee_id)) {
      seenRefreshEmp.add(line.employee_id);
      allowanceRefreshEmpIds.push(line.employee_id);
    }
    if (!hasSnap) {
      allowanceWorkedDays.set(
        line.employee_id,
        effectiveWorkedDaysForAllowances(payRun.working_days, {
          ...existingLine,
          attendanceWorkedDays: null,
        }),
      );
    }
  }
  const catalogAllowancesByEmp = await loadActiveRecurringAllowancesByEmployee(
    ctx,
    allowanceRefreshEmpIds,
    payRun.legal_entity_id,
    payRun.month,
    {
      defaultWorkingDays: payRun.working_days,
      workedDaysByEmployee: allowanceWorkedDays,
      currency: payRun.currency,
    },
  );

  const globalRules = await loadGlobalRulesForRun(
    ctx,
    payRun,
    lines.map((l) => l.employee_id),
  );
  const updates: {
    lineId: string;
    employmentId: string;
    inputs: HrPayrollInputs;
    figures: ReturnType<typeof figuresOf>;
  }[] = [];
  let syncedAttendanceBonusLines = 0;
  let syncedPerDayAllowanceLines = 0;
  let skippedManualOverrideLines = 0;

  for (const line of lines) {
    const person = people.get(line.employee_id);
    if (!person) continue;

    const existing = parseInputs(line.inputs);
    const patch = computeAttendancePayLinePatch({
      existing,
      hasSnapshot: workedDaysByEmployee.has(line.employee_id),
      workedDays: workedDaysByEmployee.get(line.employee_id),
      hasComputedBonus: computedBonusByLineId.has(line.id),
      computedBonus: computedBonusByLineId.get(line.id) ?? '0',
      catalogList: catalogAllowancesByEmp.get(line.employee_id),
      resetThis: options?.resetManualOverridesForLineId === line.id,
    });

    if (patch.bonusSkipped || patch.allowancesSkipped) {
      skippedManualOverrideLines += 1;
    }

    if (!patch.bonusChanged && !patch.allowancesChanged) {
      continue;
    }
    if (patch.bonusChanged) syncedAttendanceBonusLines += 1;
    if (patch.allowancesChanged) syncedPerDayAllowanceLines += 1;

    const mergedRaw: Record<string, unknown> = {
      ...existing,
      attendanceBonus: patch.nextAttendanceBonus,
      attendanceBonusFromPolicy: patch.nextAttendanceBonusFromPolicy,
      allowances: patch.nextAllowances,
      ...(patch.nextAttendanceWorkedDays !== undefined
        ? { attendanceWorkedDays: patch.nextAttendanceWorkedDays }
        : {}),
    };
    if (patch.nextAllowancesFromCatalog === undefined) {
      delete mergedRaw.allowancesFromCatalog;
    } else {
      mergedRaw.allowancesFromCatalog = patch.nextAllowancesFromCatalog;
    }
    const merged = zHrPayrollInputs.parse(mergedRaw);

    updates.push({
      lineId: line.id,
      employmentId: person.terms.id,
      inputs: merged,
      figures: figuresOf(person, merged, payRun.month, payRun.working_days, {
        localizationPack: payRun.localization_pack,
        currency: payRun.currency,
        globalRules: rulesForEmployee(globalRules, line.employee_id),
      }),
    });
  }

  await applyBatchLineUpdates(ctx, payRun.id, updates);

  const branchAllocationCount = await materializeDraftBranchAllocations(ctx, {
    id: payRun.id,
    legal_entity_id: payRun.legal_entity_id,
    month: payRun.month,
  });

  const hasAnySourceData =
    workedDaysByEmployee.size > 0 || computedBonusByLineId.size > 0 || branchAllocationCount > 0;

  return {
    runId: payRun.id,
    month: payRun.month,
    updatedLineCount: updates.length,
    syncedAttendanceBonusLines,
    syncedPerDayAllowanceLines,
    skippedManualOverrideLines,
    branchAllocationCount,
    nearMissCount: preview.totals.nearMissCount,
    hasAnySourceData,
  };
}

export const hrPayrollRunSyncAttendancePay = defineCommand({
  name: 'hr.payroll.run.sync_attendance_pay',
  input: zHrRunSyncAttendancePay,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { runId: string }) => ({ type: 'hr.payroll_run', id: input.runId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_line', [...LINE_UPDATE_COLUMNS]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_run', ['updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_branch_allocation', [
      ...BRANCH_ALLOCATION_WRITE_COLUMNS,
    ]),
  ],
  handler: async (
    ctx,
    input: HrRunSyncAttendancePay,
  ): Promise<HrRunSyncAttendancePayResult> => {
    userOf(ctx.actor);
    const parsed = zHrRunSyncAttendancePay.parse(input);
    const res = await syncAttendancePayForDraftRunCore(ctx, parsed.runId, {
      resetManualOverridesForLineId: parsed.resetManualOverridesForLineId,
    });

    // Zero raw VND amounts in WORM audit_event.
    ctx.audit({
      month: res.month,
      updatedLineCount: res.updatedLineCount,
      syncedAttendanceBonusLines: res.syncedAttendanceBonusLines,
      syncedPerDayAllowanceLines: res.syncedPerDayAllowanceLines,
      skippedManualOverrideLines: res.skippedManualOverrideLines,
      branchAllocationCount: res.branchAllocationCount,
      nearMissCount: res.nearMissCount,
      resetLineRequested: parsed.resetManualOverridesForLineId !== undefined,
    });

    return zHrRunSyncAttendancePayResult.parse({
      runId: res.runId,
      lines: res.updatedLineCount,
      syncedAttendanceBonusLines: res.syncedAttendanceBonusLines,
      syncedPerDayAllowanceLines: res.syncedPerDayAllowanceLines,
      skippedManualOverrideLines: res.skippedManualOverrideLines,
      branchAllocationCount: res.branchAllocationCount,
    });
  },
});

export const hrSelfAttendancePayGet = defineQuery({
  name: 'hr.self.attendance_pay.get',
  input: zHrSelfAttendancePayAsk,
  access: STAFF_ROLES,
  sensitive: true,
  auditDetail: () => ({ scope: 'hr.self_attendance_pay' }),
  handler: async (ctx, input: HrSelfAttendancePayAsk): Promise<HrSelfAttendancePayResult> => {
    const parsed = zHrSelfAttendancePayAsk.parse(input);
    const callerUserId = userOf(ctx.actor);
    const selfEmp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!selfEmp) throw selfNotLinked();

    const asOfDate = vietnamToday(new Date());
    const month = parsed.month ?? asOfDate.slice(0, 7);
    const start = monthStart(month);
    const end = monthEnd(month);

    // Note: `computeMonthlyTimesheetSnapshots` reads owner/admin-only RLS tables (`payroll_leave_entry`, draft `payroll_run`),
    // so `hr.self.attendance_pay.get` reads only member-scoped tables directly. `payroll_run` returns `working_days`
    // under member RLS once approved/paid/closed and falls back to `HR_DEFAULT_WORKING_DAYS` while draft/absent.
    const [empLocRow, visibleRunRow, logRows, shiftRows, leaveRows, policyRows, perDayRows, holidayOverrides, includeVietnamDefaults] =
      await Promise.all([
        ctx.trx
          .selectFrom('ludy_hr.payroll_employee')
          .select(['home_location_id', 'ended_on'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', selfEmp.id)
          .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_hr.payroll_run')
        .select(['working_days'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', selfEmp.legal_entity_id)
        .where('month', '=', month)
        .orderBy('created_at', 'desc')
        .limit(1)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_hr.attendance_log')
        .select(['work_date', 'checked_in_at', 'checked_out_at', 'worked_minutes', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', selfEmp.legal_entity_id)
        .where('employee_id', '=', selfEmp.id)
        .where('work_date', '>=', start)
        .where('work_date', '<=', end)
        .orderBy('work_date', 'asc')
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.shift_assignment as sa')
        .innerJoin('ludy_hr.shift_template as st', (j) =>
          j.onRef('st.org_id', '=', 'sa.org_id').onRef('st.id', '=', 'sa.shift_template_id'),
        )
        .select([
          'sa.work_date',
          'st.id as template_id',
          'st.code',
          'st.name',
          'st.start_minute',
          'st.end_minute',
          'st.break_minutes',
          'st.grace_late_minutes',
          'st.grace_early_minutes',
          'st.crosses_midnight',
        ])
        .where('sa.org_id', '=', ctx.orgId)
        .where('sa.legal_entity_id', '=', selfEmp.legal_entity_id)
        .where('sa.employee_id', '=', selfEmp.id)
        .where('sa.publish_status', '=', 'published')
        .where('sa.work_date', '>=', start)
        .where('sa.work_date', '<=', end)
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.leave_request')
        .select(['kind', 'days', 'start_on', 'end_on'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', selfEmp.legal_entity_id)
        .where('employee_id', '=', selfEmp.id)
        .where('status', '=', 'approved')
        .where('month', '=', month)
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.attendance_bonus_policy')
        .select([
          'id',
          'name',
          'bonus_amount',
          'max_late_count',
          'max_early_leave_count',
          'max_unpaid_leave_days',
          'min_worked_days',
          'allow_missing_checkout',
          'work_location_id',
          'department_id',
          'active',
          'effective_from',
          'effective_to',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', selfEmp.legal_entity_id)
        .where('active', '=', true)
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.recurring_allowance')
        .select([
          'id',
          'employee_id',
          'code',
          'label',
          'amount',
          'tax_exempt_amount',
          'prorate_cap_days',
          'effective_from',
          'effective_to',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', selfEmp.legal_entity_id)
        .where('employee_id', '=', selfEmp.id)
        .where('active', '=', true)
        .where('calc_basis', '=', 'per_worked_day')
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute(),
      loadHolidayOverrides(ctx.trx, ctx.orgId, selfEmp.legal_entity_id, start, end),
      orgIncludeVietnamHolidays(ctx.trx, ctx.orgId),
    ]);

    const shiftByDate = new Map<string, ShiftTemplateWindow>();
    for (const s of shiftRows) {
      shiftByDate.set(
        iso(s.work_date),
        toShiftTemplateWindow({
          id: s.template_id,
          code: s.code,
          name: s.name,
          start_minute: s.start_minute,
          end_minute: s.end_minute,
          break_minutes: s.break_minutes,
          grace_late_minutes: s.grace_late_minutes,
          grace_early_minutes: s.grace_early_minutes,
          crosses_midnight: s.crosses_midnight,
        }),
      );
    }

    const endedOn = empLocRow?.ended_on ? iso(empLocRow.ended_on) : null;
    let workedDaysDec = money('0');
    let lateCount = 0;
    let earlyLeaveCount = 0;
    let missingCheckoutCount = 0;

    for (const r of logRows) {
      const workDate = iso(r.work_date);
      if (endedOn !== null && workDate > endedOn) continue;
      if (r.status === 'missing_checkout' || r.worked_minutes === null) {
        missingCheckoutCount += 1;
        continue;
      }
      const mins = Math.max(0, Math.min(1440, r.worked_minutes));
      // Mirror `computeEmployeeAttendanceRollup`: only `normal_day` logs accrue worked days
      // (Sundays and statutory/org holidays count as rest/holiday overtime, not standard worked days).
      if (resolveEffectiveDayKind(workDate, holidayOverrides, includeVietnamDefaults) === 'normal_day') {
        if (r.status === 'present') {
          workedDaysDec = workedDaysDec.plus('1');
        } else if (r.status === 'half_day') {
          workedDaysDec = workedDaysDec.plus('0.5');
        } else if (r.status === 'adjusted') {
          if (mins >= HALF_DAY_THRESHOLD_MINUTES) workedDaysDec = workedDaysDec.plus('1');
          else if (mins > 0) workedDaysDec = workedDaysDec.plus('0.5');
        }
      }

      const adherence = computeShiftAdherence({
        workDate,
        checkedInAt: r.checked_in_at,
        checkedOutAt: r.checked_out_at,
        status: r.status,
        shift: shiftByDate.get(workDate) ?? null,
      });
      if (adherence.lateMinutes > 0) lateCount += 1;
      if (adherence.earlyLeaveMinutes > 0) earlyLeaveCount += 1;
    }

    let paidLeaveDec = money('0');
    let unpaidLeaveDec = money('0');
    for (const lr of leaveRows) {
      if (lr.kind === 'unpaid_leave') {
        unpaidLeaveDec = unpaidLeaveDec.plus(lr.days);
      } else if (
        lr.kind === 'annual_leave' ||
        lr.kind === 'personal_paid' ||
        lr.kind === 'comp_off'
      ) {
        paidLeaveDec = paidLeaveDec.plus(lr.days);
      }
    }

    const workedDaysStr = workedDaysDec.toDecimalPlaces(2).toFixed(2);
    const paidLeaveStr = paidLeaveDec.toDecimalPlaces(2).toFixed(2);
    const unpaidLeaveStr = unpaidLeaveDec.toDecimalPlaces(2).toFixed(2);

    const tenantLocale = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['base_currency', 'localization_pack'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const isGlobal = tenantLocale?.localization_pack === 'global';
    const selfMinorUnits = payrollCurrencyMinorUnits(tenantLocale?.base_currency ?? 'VND');
    const fmtSelfAmt = (v: ReturnType<typeof money>) =>
      selfMinorUnits > 0 ? formatPayrollAmount(v, selfMinorUnits) : toMoney(v);

    const homeLocationId = empLocRow?.home_location_id ?? null;
    const resolved = resolveEffectiveAttendanceBonusPolicy(
      policyRows as AttendanceBonusPolicyRow[],
      homeLocationId,
      selfEmp.department_id,
      month,
    );

    let attendanceBonus: HrSelfAttendancePayResult['attendanceBonus'] = null;
    if (resolved) {
      const evaluation = evaluateAttendanceBonusPolicy(
        {
          bonusAmount: resolved.policy.bonus_amount,
          maxLateCount: resolved.policy.max_late_count,
          maxEarlyLeaveCount: resolved.policy.max_early_leave_count,
          maxUnpaidLeaveDays: resolved.policy.max_unpaid_leave_days,
          minWorkedDays: resolved.policy.min_worked_days,
          allowMissingCheckout: resolved.policy.allow_missing_checkout,
          minorUnits: selfMinorUnits,
        },
        {
          lateCount,
          earlyLeaveCount,
          unpaidLeaveDays: unpaidLeaveStr,
          workedDays: workedDaysStr,
          missingCheckoutCount,
        },
      );
      const workedShortfall =
        resolved.policy.min_worked_days !== null &&
        money(resolved.policy.min_worked_days).gt(workedDaysDec)
          ? money(resolved.policy.min_worked_days).minus(workedDaysDec).toDecimalPlaces(2).toFixed(2)
          : '0.00';

      attendanceBonus = {
        policyId: resolved.policy.id,
        policyName: resolved.policy.name,
        policyScope: resolved.scope,
        bonusAmount: fmtSelfAmt(money(resolved.policy.bonus_amount).toDecimalPlaces(selfMinorUnits)),
        thresholds: {
          maxLateCount: resolved.policy.max_late_count,
          maxEarlyLeaveCount: resolved.policy.max_early_leave_count,
          maxUnpaidLeaveDays: resolved.policy.max_unpaid_leave_days,
          minWorkedDays: resolved.policy.min_worked_days,
          allowMissingCheckout: resolved.policy.allow_missing_checkout,
        },
        qualified: evaluation.qualified,
        nearMiss: evaluation.nearMiss,
        nearMissReason: evaluation.nearMissReason,
        failedReasons: evaluation.failedReasons,
        awardedAmount: evaluation.awardedAmount,
        forfeitedAmount: evaluation.forfeitedAmount,
        remainingMargins: {
          lateRemaining: evaluation.margins.lateRemaining,
          earlyLeaveRemaining: evaluation.margins.earlyLeaveRemaining,
          unpaidLeaveDaysRemaining: evaluation.margins.unpaidLeaveDaysRemaining,
          workedDaysShortfall: workedShortfall,
          missingCheckoutAllowed: resolved.policy.allow_missing_checkout,
        },
      };
    }

    const perDayEval = evaluatePerDayAllowancesForEmployee(
      perDayRows.map((r) => ({
        id: r.id,
        employee_id: r.employee_id,
        code: r.code as AllowanceExemptionCode,
        label: r.label,
        amount: r.amount,
        tax_exempt_amount: r.tax_exempt_amount,
        prorate_cap_days: r.prorate_cap_days,
        effective_from: r.effective_from,
        effective_to: r.effective_to,
      })),
      workedDaysStr,
      month,
      selfMinorUnits,
      isGlobal,
    );

    const mealCap = isGlobal
      ? money('0')
      : money(resolveRecurringAllowanceCap('lunch', month, PAYROLL_RULES).cap);
    let mealAccrued = money('0');
    let mealTaxExemptUsed = money('0');
    for (const item of perDayEval.items) {
      if (item.code === 'lunch') {
        mealAccrued = mealAccrued.plus(item.amount);
        mealTaxExemptUsed = mealTaxExemptUsed.plus(item.taxExemptAmount);
      }
    }
    const mealCapRemaining =
      !isGlobal && mealCap.gt(mealTaxExemptUsed)
        ? mealCap.minus(mealTaxExemptUsed)
        : money('0');

    return zHrSelfAttendancePayResult.parse({
      month,
      asOfDate,
      employeeId: selfEmp.id,
      legalEntityId: selfEmp.legal_entity_id,
      metrics: {
        standardDays: money(visibleRunRow?.working_days ?? HR_DEFAULT_WORKING_DAYS)
          .toDecimalPlaces(2)
          .toFixed(2),
        workedDays: workedDaysStr,
        paidLeaveDays: paidLeaveStr,
        unpaidLeaveDays: unpaidLeaveStr,
        lateCount,
        earlyLeaveCount,
        missingCheckoutCount,
      },
      attendanceBonus,
      perWorkedDayAllowances: perDayEval.items.map((item) => ({
        allowanceId: item.allowanceId,
        code: item.code,
        label: item.label,
        dailyRate: item.dailyRate,
        prorateCapDays: item.prorateCapDays,
        effectiveDays: item.effectiveDays,
        capped: item.capped,
        accruedAmount: item.amount,
        taxExemptAmount: item.taxExemptAmount,
        taxableAmount: item.taxableAmount,
        capLimit: item.capLimit,
        capExceeded: item.capExceeded,
      })),
      perWorkedDayTotals: {
        accruedTotal: perDayEval.totalAmount,
        taxExemptTotal: perDayEval.totalTaxExempt,
        taxableTotal: perDayEval.totalTaxable,
        mealCapMonthlyLimit: fmtSelfAmt(mealCap),
        mealAccruedAmount: fmtSelfAmt(mealAccrued),
        mealTaxExemptUsed: fmtSelfAmt(mealTaxExemptUsed),
        mealCapRemaining: fmtSelfAmt(mealCapRemaining),
        mealCapExceeded: perDayEval.mealCapExceeded,
      },
    });
  },
});

export const hrAttendancePayQueries = [hrPayrollAttendancePayPreview, hrSelfAttendancePayGet];
export const hrAttendancePayCommands = [hrPayrollRunSyncAttendancePay];
