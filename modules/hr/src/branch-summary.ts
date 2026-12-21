// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 38A S38A-2 (#9862, docs/plan/payroll.md section 36):
// Salary-safe multi-branch attendance, staffing coverage, floater hours, and labor cost summary.
// CRITICAL SECURITY BOUNDARY:
// - Non-admin callers (including branch managers) NEVER query payroll_employment or payroll_line
//   AND have ALL laborCost / VND fields strictly omitted from the response.
// - Owner/admin callers receive decimal.js VND estimated labor cost with Art. 98 commentary multipliers tagged.
import { money, type DecimalValue } from '@ludy/l10n-vn';
import {
  HR_OVERTIME_COMMENTARY_RULES,
  HR_OVERTIME_DAY_TYPES,
  vietnamMonth,
  zHrBranchSummaryGet,
  type HrAttendanceStatus,
  type HrBranchSummaryGet,
  type HrBranchSummaryItem,
  type HrBranchSummaryLaborCost,
  type HrBranchSummaryOvertimeRuleTag,
  type HrBranchSummaryResult,
  type HrBranchSummaryTotals,
  type HrOvertimeDayType,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import { STAFF_ROLES } from './leave-requests.ts';
import { diffDaysInclusive, dowSundayZero, enumerateDates } from './branch-gaps.ts';
import {
  evaluateLaborCodeArt107Caps,
  loadActiveOvertimeTotalsByEmployees,
  loadOrgAnnualOvertimeCap,
  shiftTemplateNetHours,
} from './overtime-caps.ts';
import {
  computeShiftAdherence,
  computeShiftWindowMs,
  forbiddenRosterError,
  isoDateOnly,
  resolveManagerScope,
  toShiftTemplateWindow,
} from './shifts.ts';

const MAX_BRANCH_SUMMARY_SPAN_DAYS = 93;
const STANDARD_MONTHLY_WORKDAYS = money(26);
const DEFAULT_SCHEDULED_HOURS_PER_DAY = money(8);
// Vietnam Labor Code 2019 Art. 98(2)-(3) commentary premiums (matching packages/l10n-vn/src/payroll/calculator.ts)
const NIGHT_WORK_PREMIUM = money('0.3');
const NIGHT_OT_EXTRA_FACTOR = money('0.2');
const ZERO = money(0);

function lastDayOfMonth(month: string): string {
  const [y, m] = month.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y!, m!, 0)).getUTCDate();
  return `${month}-${String(lastDay).padStart(2, '0')}`;
}

function fmtHours(value: DecimalValue): string {
  return (value.lt(ZERO) ? ZERO : value).toDecimalPlaces(2).toFixed(2);
}

function fmtVnd(value: DecimalValue): string {
  return (value.lt(ZERO) ? ZERO : value).toDecimalPlaces(0).toFixed(0);
}

function calcCoveragePercent(fulfilled: number, targetTotal: number, scheduled: number): number {
  if (targetTotal <= 0) return scheduled > 0 ? 100 : 0;
  const pct = Number(money(fulfilled).mul(100).div(targetTotal).toDecimalPlaces(1).toFixed(1));
  return Math.min(100, Math.max(0, pct));
}

function resolveEffectiveHourlyRate(
  terms: ReadonlyArray<{ effectiveFrom: string; rate: DecimalValue }> | undefined,
  workDate: string,
): DecimalValue | null {
  if (!terms || terms.length === 0) return null;
  for (const term of terms) {
    if (term.effectiveFrom <= workDate) return term.rate;
  }
  return null;
}

function pickMatchingAssignment<T extends { work_location_id: string | null; shift_template_id: string }>(
  list: readonly T[] | undefined,
  preferredLocId: string | null,
  workDate: string,
  checkedInAt: Date | null,
  tplById: Map<string, { start_minute: number; end_minute: number; crosses_midnight: boolean }>,
): T | undefined {
  if (!list || list.length === 0) return undefined;
  if (list.length === 1) return list[0];
  const locMatched = preferredLocId ? list.filter((a) => a.work_location_id === preferredLocId) : list;
  const pool = locMatched.length > 0 ? locMatched : list;
  if (pool.length === 1 || !checkedInAt) return pool[0];
  const checkInMs = checkedInAt.getTime();
  let best = pool[0]!;
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const a of pool) {
    const tpl = tplById.get(a.shift_template_id);
    if (!tpl) continue;
    const { startMs } = computeShiftWindowMs(workDate, {
      startMinute: tpl.start_minute,
      endMinute: tpl.end_minute,
      crossesMidnight: tpl.crosses_midnight,
    });
    const diff = Math.abs(checkInMs - startMs);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = a;
    }
  }
  return best;
}

function overtimeCommentaryTags(): HrBranchSummaryOvertimeRuleTag[] {
  return HR_OVERTIME_DAY_TYPES.map((dayType) => {
    const rule = HR_OVERTIME_COMMENTARY_RULES[dayType];
    return {
      dayType,
      multiplierPercent: rule.multiplierPercent,
      ruleId: rule.ruleId,
      status: rule.status,
    };
  });
}

function deriveHourlyRateVnd(term: {
  pay_basis: string;
  base_wage: string;
  hourly_rate: string | null;
  scheduled_hours_per_day: string | null;
}): DecimalValue | null {
  if (term.pay_basis === 'hourly') {
    const raw = term.hourly_rate ?? term.base_wage;
    const rate = money(raw);
    return rate.gt(ZERO) ? rate : null;
  }
  const base = money(term.base_wage);
  if (base.lte(ZERO)) return null;
  const rawDaily = term.scheduled_hours_per_day ? money(term.scheduled_hours_per_day) : DEFAULT_SCHEDULED_HOURS_PER_DAY;
  const dailyHours = rawDaily.gt(ZERO) ? rawDaily : DEFAULT_SCHEDULED_HOURS_PER_DAY;
  return base.div(STANDARD_MONTHLY_WORKDAYS.mul(dailyHours));
}

export const hrBranchSummaryGet = defineQuery({
  name: 'hr.branch.summary.get',
  input: zHrBranchSummaryGet,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input: HrBranchSummaryGet): Promise<HrBranchSummaryResult> => {
    const parsed = zHrBranchSummaryGet.parse(input);
    const { isAdmin, legalEntityId, managedLocationIds } = await resolveManagerScope(
      ctx,
      parsed.legalEntityId,
      undefined,
      { allowLocationManagers: true, requestedWorkLocationId: parsed.workLocationId },
    );

    if (!isAdmin && managedLocationIds.size === 0) {
      throw forbiddenRosterError();
    }

    let dateFrom: string;
    let dateTo: string;
    if (parsed.dateFrom && parsed.dateTo) {
      if (diffDaysInclusive(parsed.dateFrom, parsed.dateTo) > MAX_BRANCH_SUMMARY_SPAN_DAYS) {
        throw new DomainError(
          'VALIDATION',
          422,
          `Khoảng thời gian báo cáo chi nhánh tối đa ${MAX_BRANCH_SUMMARY_SPAN_DAYS} ngày`,
        );
      }
      dateFrom = parsed.dateFrom;
      dateTo = parsed.dateTo;
    } else {
      const month = parsed.month ?? vietnamMonth(new Date());
      dateFrom = `${month}-01`;
      dateTo = lastDayOfMonth(month);
    }

    let locQ = ctx.trx
      .selectFrom('ludy_hr.work_location')
      .select(['id', 'code', 'name', 'manager_user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('archived_at', 'is', null)
      .orderBy('code', 'asc')
      .orderBy('id', 'asc');
    if (parsed.workLocationId) {
      locQ = locQ.where('id', '=', parsed.workLocationId);
    }
    if (!isAdmin) {
      locQ = locQ.where('id', 'in', [...managedLocationIds]);
    }

    const branchesRaw = await locQ.execute();
    if (branchesRaw.length === 0) {
      const emptyTotals: HrBranchSummaryTotals = {
        scheduledShifts: 0,
        targetHeadcountTotal: 0,
        coveragePercent: 0,
        understaffedCount: 0,
        criticalUnderstaffedCount: 0,
        workedHours: '0.00',
        lateCount: 0,
        earlyLeaveCount: 0,
        missingCheckoutCount: 0,
        outOfZoneCount: 0,
        overtimeHours: '0.00',
        otCapAlertCount: 0,
        floaterHoursLent: '0.00',
        floaterHoursBorrowed: '0.00',
        ...(isAdmin
          ? {
              laborCost: {
                estimatedNormalCostVnd: '0',
                estimatedOvertimeCostVnd: '0',
                estimatedTotalLaborCostVnd: '0',
                overtimeMultiplierRules: overtimeCommentaryTags(),
                employeesWithWageRateCount: 0,
                employeesMissingWageRateCount: 0,
              },
            }
          : {}),
      };
      return {
        legalEntityId,
        dateFrom,
        dateTo,
        includesLaborCost: isAdmin,
        branches: [],
        totals: emptyTotals,
      };
    }

    const branchIds = branchesRaw.map((b) => b.id);
    const branchIdSet = new Set(branchIds);
    const years = [...new Set([dateFrom.slice(0, 4), dateTo.slice(0, 4)])];

    let assignQ = ctx.trx
      .selectFrom('ludy_hr.shift_assignment')
      .select(['id', 'employee_id', 'department_id', 'work_location_id', 'shift_template_id', 'work_date'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('work_date', '>=', dateFrom)
      .where('work_date', '<=', dateTo);
    if (!isAdmin) {
      assignQ = assignQ.where('work_location_id', 'in', branchIds);
    }

    const [targets, templates, assignments, attendanceLogs, otRowsInRange, annualCapHours] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_hr.shift_staffing_target')
        .select([
          'id',
          'work_location_id',
          'department_id',
          'shift_template_id',
          'day_of_week',
          'min_headcount',
          'target_headcount',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('work_location_id', 'in', branchIds)
        .where('archived_at', 'is', null)
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.shift_template')
        .select([
          'id',
          'code',
          'name',
          'start_minute',
          'end_minute',
          'break_minutes',
          'grace_late_minutes',
          'grace_early_minutes',
          'crosses_midnight',
          'archived_at',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .execute(),
      assignQ.execute(),
      ctx.trx
        .selectFrom('ludy_hr.attendance_log')
        .select([
          'employee_id',
          'work_date',
          'work_location_id',
          'checked_in_at',
          'checked_out_at',
          'worked_minutes',
          'status',
          'geofence_status',
          'checkout_geofence_status',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('work_date', '>=', dateFrom)
        .where('work_date', '<=', dateTo)
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.overtime_request')
        .select(['employee_id', 'work_date', 'hours', 'day_type', 'is_night', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('work_date', '>=', dateFrom)
        .where('work_date', '<=', dateTo)
        .where('status', 'in', ['pending_l1', 'pending_final', 'approved'])
        .execute(),
      loadOrgAnnualOvertimeCap(ctx.trx, ctx.orgId),
    ]);

    const tplById = new Map(templates.map((t) => [t.id, t]));
    const assignByEmpDate = new Map<string, Array<(typeof assignments)[number]>>();
    const assignByDateLocTpl = new Map<string, Array<(typeof assignments)[number]>>();
    for (const a of assignments) {
      const wd = isoDateOnly(a.work_date);
      const empKey = `${a.employee_id}:${wd}`;
      const empList = assignByEmpDate.get(empKey);
      if (empList) empList.push(a);
      else assignByEmpDate.set(empKey, [a]);

      if (a.work_location_id) {
        const slotKey = `${wd}|${a.work_location_id}|${a.shift_template_id}`;
        const slotList = assignByDateLocTpl.get(slotKey);
        if (slotList) slotList.push(a);
        else assignByDateLocTpl.set(slotKey, [a]);
      }
    }

    const allEmployeeIds = [
      ...new Set([
        ...assignments.map((a) => a.employee_id),
        ...attendanceLogs.map((l) => l.employee_id),
        ...otRowsInRange.map((o) => o.employee_id),
      ]),
    ];

    const otAcc = await loadActiveOvertimeTotalsByEmployees(ctx.trx, ctx.orgId, allEmployeeIds, years);

    // Admin-only queries: home_location_id for floater lending/borrowing + payroll_employment for VND labor cost.
    // Non-admin callers NEVER touch payroll_employee or payroll_employment!
    const empHomeLocById = new Map<string, string | null>();
    const hourlyRatesByEmp = new Map<string, Array<{ effectiveFrom: string; rate: DecimalValue }>>();
    if (isAdmin && allEmployeeIds.length > 0) {
      const [empRows, termRows] = await Promise.all([
        ctx.trx
          .selectFrom('ludy_hr.payroll_employee')
          .select(['id', 'home_location_id'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', legalEntityId)
          .where('id', 'in', allEmployeeIds)
          .execute(),
        ctx.trx
          .selectFrom('ludy_hr.payroll_employment')
          .select(['employee_id', 'pay_basis', 'base_wage', 'hourly_rate', 'scheduled_hours_per_day', 'effective_from'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', legalEntityId)
          .where('employee_id', 'in', allEmployeeIds)
          .where('effective_from', '<=', dateTo)
          .orderBy('effective_from', 'desc')
          .orderBy('created_at', 'desc')
          .execute(),
      ]);

      for (const e of empRows) {
        empHomeLocById.set(e.id, e.home_location_id);
      }
      for (const term of termRows) {
        const derived = deriveHourlyRateVnd(term);
        if (derived === null) continue;
        const effectiveFrom = isoDateOnly(term.effective_from);
        const list = hourlyRatesByEmp.get(term.employee_id);
        if (list) {
          // Keep the newest row per effective_from (already ordered by created_at desc)
          if (list[list.length - 1]?.effectiveFrom !== effectiveFrom) {
            list.push({ effectiveFrom, rate: derived });
          }
        } else {
          hourlyRatesByEmp.set(term.employee_id, [{ effectiveFrom, rate: derived }]);
        }
      }
    }

    interface BranchAcc {
      scheduledShifts: number;
      targetHeadcountTotal: number;
      fulfilledHeadcountTotal: number;
      understaffedCount: number;
      criticalUnderstaffedCount: number;
      workedHours: DecimalValue;
      lateCount: number;
      earlyLeaveCount: number;
      missingCheckoutCount: number;
      outOfZoneCount: number;
      overtimeHours: DecimalValue;
      floaterHoursLent: DecimalValue;
      floaterHoursBorrowed: DecimalValue;
      branchEmpDates: Map<string, Set<string>>;
      actualWorkedByEmpDate: Map<string, DecimalValue>;
      scheduledHoursByEmpDate: Map<string, DecimalValue>;
      approvedOtRows: Array<{
        employeeId: string;
        workDate: string;
        hours: DecimalValue;
        dayType: HrOvertimeDayType;
        isNight: boolean;
      }>;
    }

    const accByBranch = new Map<string, BranchAcc>();
    for (const b of branchesRaw) {
      accByBranch.set(b.id, {
        scheduledShifts: 0,
        targetHeadcountTotal: 0,
        fulfilledHeadcountTotal: 0,
        understaffedCount: 0,
        criticalUnderstaffedCount: 0,
        workedHours: ZERO,
        lateCount: 0,
        earlyLeaveCount: 0,
        missingCheckoutCount: 0,
        outOfZoneCount: 0,
        overtimeHours: ZERO,
        floaterHoursLent: ZERO,
        floaterHoursBorrowed: ZERO,
        branchEmpDates: new Map(),
        actualWorkedByEmpDate: new Map(),
        scheduledHoursByEmpDate: new Map(),
        approvedOtRows: [],
      });
    }

    const trackEmpDate = (acc: BranchAcc, empId: string, workDate: string): void => {
      let dates = acc.branchEmpDates.get(empId);
      if (!dates) {
        dates = new Set();
        acc.branchEmpDates.set(empId, dates);
      }
      dates.add(workDate);
    };

    // 1. Scheduled shifts & floater hours lent/borrowed
    for (const a of assignments) {
      const tpl = tplById.get(a.shift_template_id);
      const shiftHours = tpl ? shiftTemplateNetHours(tpl) : ZERO;
      const wd = isoDateOnly(a.work_date);
      const locId = a.work_location_id;

      if (locId && branchIdSet.has(locId)) {
        const acc = accByBranch.get(locId)!;
        acc.scheduledShifts += 1;
        trackEmpDate(acc, a.employee_id, wd);
        const empDateKey = `${a.employee_id}:${wd}`;
        acc.scheduledHoursByEmpDate.set(
          empDateKey,
          (acc.scheduledHoursByEmpDate.get(empDateKey) ?? ZERO).plus(shiftHours),
        );
      }

      if (isAdmin && locId) {
        const homeLocId = empHomeLocById.get(a.employee_id) ?? null;
        if (homeLocId && homeLocId !== locId) {
          const borrowedAcc = accByBranch.get(locId);
          if (borrowedAcc) {
            borrowedAcc.floaterHoursBorrowed = borrowedAcc.floaterHoursBorrowed.plus(shiftHours);
          }
          const lentAcc = accByBranch.get(homeLocId);
          if (lentAcc) {
            lentAcc.floaterHoursLent = lentAcc.floaterHoursLent.plus(shiftHours);
          }
        }
      }
    }

    // 2. Staffing targets vs assigned counts
    type TargetRow = (typeof targets)[number];
    const targetGroups = new Map<
      string,
      {
        workLocationId: string;
        departmentId: string | null;
        shiftTemplateId: string;
        wildcard: TargetRow | null;
        byDow: Map<number, TargetRow>;
      }
    >();
    for (const t of targets) {
      if (!t.work_location_id || !branchIdSet.has(t.work_location_id)) continue;
      const tpl = tplById.get(t.shift_template_id);
      if (!tpl || tpl.archived_at !== null) continue;
      const key = `${t.work_location_id}|${t.department_id ?? ''}|${t.shift_template_id}`;
      let grp = targetGroups.get(key);
      if (!grp) {
        grp = {
          workLocationId: t.work_location_id,
          departmentId: t.department_id,
          shiftTemplateId: t.shift_template_id,
          wildcard: null,
          byDow: new Map(),
        };
        targetGroups.set(key, grp);
      }
      if (t.day_of_week === null) grp.wildcard = t;
      else grp.byDow.set(t.day_of_week, t);
    }

    const dates = enumerateDates(dateFrom, dateTo);
    for (const d of dates) {
      const dow = dowSundayZero(d);
      for (const grp of targetGroups.values()) {
        const target = grp.byDow.get(dow) ?? grp.wildcard;
        if (!target) continue;
        if (target.target_headcount <= 0 && target.min_headcount <= 0) continue;

        const acc = accByBranch.get(grp.workLocationId)!;
        acc.targetHeadcountTotal += target.target_headcount;

        const slotAssigns = assignByDateLocTpl.get(`${d}|${grp.workLocationId}|${grp.shiftTemplateId}`) ?? [];
        let assignedCount = 0;
        for (const a of slotAssigns) {
          if (grp.departmentId !== null && a.department_id !== grp.departmentId) continue;
          assignedCount += 1;
        }
        acc.fulfilledHeadcountTotal += Math.min(assignedCount, target.target_headcount);
        if (assignedCount < target.target_headcount) {
          acc.understaffedCount += 1;
          if (assignedCount < target.min_headcount) {
            acc.criticalUnderstaffedCount += 1;
          }
        }
      }
    }

    // 3. Attendance logs (worked hours, adherence, missing checkout, out-of-zone)
    for (const log of attendanceLogs) {
      const wd = isoDateOnly(log.work_date);
      const checkedInAt = log.checked_in_at ? new Date(log.checked_in_at) : null;
      const dayAssigns = assignByEmpDate.get(`${log.employee_id}:${wd}`);
      const assign = pickMatchingAssignment(dayAssigns, log.work_location_id, wd, checkedInAt, tplById);
      const resolvedLocId =
        log.work_location_id ??
        assign?.work_location_id ??
        (isAdmin ? (empHomeLocById.get(log.employee_id) ?? null) : null);
      if (!resolvedLocId || !branchIdSet.has(resolvedLocId)) continue;

      const acc = accByBranch.get(resolvedLocId)!;
      trackEmpDate(acc, log.employee_id, wd);

      const workedMins = log.worked_minutes ?? 0;
      if (workedMins > 0) {
        const hrs = money(workedMins).div(60);
        acc.workedHours = acc.workedHours.plus(hrs);
        const empDateKey = `${log.employee_id}:${wd}`;
        acc.actualWorkedByEmpDate.set(
          empDateKey,
          (acc.actualWorkedByEmpDate.get(empDateKey) ?? ZERO).plus(hrs),
        );
      }

      if (log.status === 'missing_checkout') {
        acc.missingCheckoutCount += 1;
      }
      if (log.geofence_status === 'out_of_zone' || log.checkout_geofence_status === 'out_of_zone') {
        acc.outOfZoneCount += 1;
      }

      if (assign) {
        const tpl = tplById.get(assign.shift_template_id);
        if (tpl) {
          const adherence = computeShiftAdherence({
            workDate: wd,
            checkedInAt,
            checkedOutAt: log.checked_out_at ? new Date(log.checked_out_at) : null,
            status: log.status as HrAttendanceStatus,
            shift: toShiftTemplateWindow(tpl),
          });
          if (adherence.lateMinutes > 0) acc.lateCount += 1;
          if (adherence.earlyLeaveMinutes > 0) acc.earlyLeaveCount += 1;
        }
      }
    }

    // 4. Approved overtime hours attributed to branches
    for (const ot of otRowsInRange) {
      const wd = isoDateOnly(ot.work_date);
      const dayAssigns = assignByEmpDate.get(`${ot.employee_id}:${wd}`) ?? [];
      const matchedAssign =
        dayAssigns.find((a) => a.work_location_id !== null && branchIdSet.has(a.work_location_id)) ?? dayAssigns[0];
      const resolvedLocId =
        matchedAssign?.work_location_id ?? (isAdmin ? (empHomeLocById.get(ot.employee_id) ?? null) : null);
      if (!resolvedLocId || !branchIdSet.has(resolvedLocId)) continue;

      const acc = accByBranch.get(resolvedLocId)!;
      trackEmpDate(acc, ot.employee_id, wd);

      if (ot.status === 'approved') {
        const hrs = money(ot.hours);
        acc.overtimeHours = acc.overtimeHours.plus(hrs);
        acc.approvedOtRows.push({
          employeeId: ot.employee_id,
          workDate: wd,
          hours: hrs,
          dayType: ot.day_type as HrOvertimeDayType,
          isNight: Boolean(ot.is_night),
        });
      }
    }

    const ruleTags = overtimeCommentaryTags();
    let totalScheduledShifts = 0;
    let totalTargetHeadcount = 0;
    let totalFulfilledHeadcount = 0;
    let totalUnderstaffed = 0;
    let totalCriticalUnderstaffed = 0;
    let totalWorkedHours = ZERO;
    let totalLateCount = 0;
    let totalEarlyLeaveCount = 0;
    let totalMissingCheckoutCount = 0;
    let totalOutOfZoneCount = 0;
    let totalOvertimeHours = ZERO;
    let totalFloaterLent = ZERO;
    let totalFloaterBorrowed = ZERO;
    const totalAlertEmployees = new Set<string>();

    // Admin-only aggregate cost accumulators
    let totalNormalCostVnd = ZERO;
    let totalOvertimeCostVnd = ZERO;
    const totalWithWageEmps = new Set<string>();
    const totalMissingWageEmps = new Set<string>();

    const branches: HrBranchSummaryItem[] = branchesRaw.map((b) => {
      const acc = accByBranch.get(b.id)!;

      // Distinct employees with Art. 107 OT cap alerts in this branch
      const alertEmps = new Set<string>();
      for (const [empId, empDates] of acc.branchEmpDates.entries()) {
        for (const wd of empDates) {
          const dayAssigns = assignByEmpDate.get(`${empId}:${wd}`) ?? [];
          let dayNormalHours = ZERO;
          for (const a of dayAssigns) {
            const tpl = tplById.get(a.shift_template_id);
            if (tpl) dayNormalHours = dayNormalHours.plus(shiftTemplateNetHours(tpl));
          }
          const capEval = evaluateLaborCodeArt107Caps({
            normalShiftHoursToday: dayNormalHours,
            existingDailyOtHours: otAcc.dayHours.get(`${empId}:${wd}`) ?? ZERO,
            existingMonthlyOtHours: otAcc.monthHours.get(`${empId}:${wd.slice(0, 7)}`) ?? ZERO,
            existingAnnualOtHours: otAcc.yearHours.get(`${empId}:${wd.slice(0, 4)}`) ?? ZERO,
            annualCapHours,
          });
          if (capEval.warnings.length > 0) {
            alertEmps.add(empId);
            totalAlertEmployees.add(empId);
            break;
          }
        }
      }

      totalScheduledShifts += acc.scheduledShifts;
      totalTargetHeadcount += acc.targetHeadcountTotal;
      totalFulfilledHeadcount += acc.fulfilledHeadcountTotal;
      totalUnderstaffed += acc.understaffedCount;
      totalCriticalUnderstaffed += acc.criticalUnderstaffedCount;
      totalWorkedHours = totalWorkedHours.plus(acc.workedHours);
      totalLateCount += acc.lateCount;
      totalEarlyLeaveCount += acc.earlyLeaveCount;
      totalMissingCheckoutCount += acc.missingCheckoutCount;
      totalOutOfZoneCount += acc.outOfZoneCount;
      totalOvertimeHours = totalOvertimeHours.plus(acc.overtimeHours);
      totalFloaterLent = totalFloaterLent.plus(acc.floaterHoursLent);
      totalFloaterBorrowed = totalFloaterBorrowed.plus(acc.floaterHoursBorrowed);

      const baseItem: HrBranchSummaryItem = {
        workLocationId: b.id,
        workLocationCode: b.code,
        workLocationName: b.name,
        managerUserId: b.manager_user_id,
        scheduledShifts: acc.scheduledShifts,
        targetHeadcountTotal: acc.targetHeadcountTotal,
        coveragePercent: calcCoveragePercent(
          acc.fulfilledHeadcountTotal,
          acc.targetHeadcountTotal,
          acc.scheduledShifts,
        ),
        understaffedCount: acc.understaffedCount,
        criticalUnderstaffedCount: acc.criticalUnderstaffedCount,
        workedHours: fmtHours(acc.workedHours),
        lateCount: acc.lateCount,
        earlyLeaveCount: acc.earlyLeaveCount,
        missingCheckoutCount: acc.missingCheckoutCount,
        outOfZoneCount: acc.outOfZoneCount,
        overtimeHours: fmtHours(acc.overtimeHours),
        otCapAlertCount: alertEmps.size,
        floaterHoursLent: fmtHours(acc.floaterHoursLent),
        floaterHoursBorrowed: fmtHours(acc.floaterHoursBorrowed),
      };

      if (!isAdmin) {
        // Strictly omit laborCost key for non-admin callers (including branch managers).
        return baseItem;
      }

      let branchNormalCost = ZERO;
      let branchOtCost = ZERO;
      const withWage = new Set<string>();
      const missingWage = new Set<string>();

      for (const [empId, empDates] of acc.branchEmpDates.entries()) {
        const terms = hourlyRatesByEmp.get(empId);
        let empHasAnyRate = false;
        for (const wd of empDates) {
          const rate = resolveEffectiveHourlyRate(terms, wd);
          if (!rate) continue;
          empHasAnyRate = true;
          const empDateKey = `${empId}:${wd}`;
          const actual = acc.actualWorkedByEmpDate.get(empDateKey);
          const normalHours =
            actual && actual.gt(ZERO) ? actual : (acc.scheduledHoursByEmpDate.get(empDateKey) ?? ZERO);
          if (normalHours.gt(ZERO)) {
            branchNormalCost = branchNormalCost.plus(normalHours.mul(rate));
          }
        }
        if (empHasAnyRate) {
          withWage.add(empId);
          totalWithWageEmps.add(empId);
        } else {
          missingWage.add(empId);
          totalMissingWageEmps.add(empId);
        }
      }

      for (const ot of acc.approvedOtRows) {
        const rate = resolveEffectiveHourlyRate(hourlyRatesByEmp.get(ot.employeeId), ot.workDate);
        if (!rate) {
          missingWage.add(ot.employeeId);
          totalMissingWageEmps.add(ot.employeeId);
          continue;
        }
        withWage.add(ot.employeeId);
        totalWithWageEmps.add(ot.employeeId);
        const rule = HR_OVERTIME_COMMENTARY_RULES[ot.dayType];
        const dayMultiple = money(rule.multiplierPercent).div(100);
        const effectiveMultiple = ot.isNight
          ? dayMultiple.plus(NIGHT_WORK_PREMIUM).plus(NIGHT_OT_EXTRA_FACTOR.mul(dayMultiple))
          : dayMultiple;
        branchOtCost = branchOtCost.plus(ot.hours.mul(rate).mul(effectiveMultiple));
      }

      totalNormalCostVnd = totalNormalCostVnd.plus(branchNormalCost);
      totalOvertimeCostVnd = totalOvertimeCostVnd.plus(branchOtCost);

      const laborCost: HrBranchSummaryLaborCost = {
        estimatedNormalCostVnd: fmtVnd(branchNormalCost),
        estimatedOvertimeCostVnd: fmtVnd(branchOtCost),
        estimatedTotalLaborCostVnd: fmtVnd(branchNormalCost.plus(branchOtCost)),
        overtimeMultiplierRules: ruleTags,
        employeesWithWageRateCount: withWage.size,
        employeesMissingWageRateCount: missingWage.size,
      };

      return {
        ...baseItem,
        laborCost,
      };
    });

    const totalsBase: HrBranchSummaryTotals = {
      scheduledShifts: totalScheduledShifts,
      targetHeadcountTotal: totalTargetHeadcount,
      coveragePercent: calcCoveragePercent(totalFulfilledHeadcount, totalTargetHeadcount, totalScheduledShifts),
      understaffedCount: totalUnderstaffed,
      criticalUnderstaffedCount: totalCriticalUnderstaffed,
      workedHours: fmtHours(totalWorkedHours),
      lateCount: totalLateCount,
      earlyLeaveCount: totalEarlyLeaveCount,
      missingCheckoutCount: totalMissingCheckoutCount,
      outOfZoneCount: totalOutOfZoneCount,
      overtimeHours: fmtHours(totalOvertimeHours),
      otCapAlertCount: totalAlertEmployees.size,
      floaterHoursLent: fmtHours(totalFloaterLent),
      floaterHoursBorrowed: fmtHours(totalFloaterBorrowed),
    };

    const totals: HrBranchSummaryTotals = isAdmin
      ? {
          ...totalsBase,
          laborCost: {
            estimatedNormalCostVnd: fmtVnd(totalNormalCostVnd),
            estimatedOvertimeCostVnd: fmtVnd(totalOvertimeCostVnd),
            estimatedTotalLaborCostVnd: fmtVnd(totalNormalCostVnd.plus(totalOvertimeCostVnd)),
            overtimeMultiplierRules: ruleTags,
            employeesWithWageRateCount: totalWithWageEmps.size,
            employeesMissingWageRateCount: totalMissingWageEmps.size,
          },
        }
      : totalsBase;

    return {
      legalEntityId,
      dateFrom,
      dateTo,
      includesLaborCost: isAdmin,
      branches,
      totals,
    };
  },
});

export const hrBranchSummaryQueries = [hrBranchSummaryGet] as const;
