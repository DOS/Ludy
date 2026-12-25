// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 44 (S44-1, #12703, docs/plan/payroll.md Section 46):
// Zero-migration read/preview aggregators for 1-click Leave Preview (`hr.self.leave.preview`)
// and role-differentiated Team Out-of-Office Calendar (`hr.team.leave_calendar.read`).
//
// Security & privacy invariants:
// - ZERO SQL migrations and ZERO new write paths (mutations remain on existing Runtime.execute commands).
// - NEVER queries `ludy_hr.payroll_employment` and NEVER calls `ctx.open` / `ctx.openMany` (`0` vault unseals).
// - All monetary and leave-day arithmetic uses `decimal.js` via `@ludy/l10n-vn`, never JS floats.
// - Peer privacy: `staff_peer` never receives teammate `kind`, `reason`, medical/BHXH fields,
//   teammate pending rows, or salary data.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  HR_CARRYOVER_DEFAULT_EXPIRY_MONTH_DAY,
  HR_DEFAULT_WORKING_DAYS,
  HR_LEAVE_CATEGORIES,
  HR_TEAM_ABSENCE_MAX_SPAN_DAYS,
  HR_TEAM_MANAGER_COVERAGE_DAYS,
  countEffectiveLeaveWorkdays,
  isVietnamPack,
  listEffectiveHolidaysForYear,
  vietnamToday,
  zHrSelfLeavePreviewInput,
  zHrTeamLeaveCalendarReadInput,
  type HrAbsenceOverlap,
  type HrEffectiveHolidayItem,
  type HrHolidayOverrideKind,
  type HrLeaveCategory,
  type HrLeaveEntryView,
  type HrLeavePayrollImpactKind,
  type HrLeavePayrollImpactNoteCode,
  type HrLeaveRequestKind,
  type HrSelfLeaveOverlapMember,
  type HrSelfLeavePreviewInput,
  type HrSelfLeavePreviewResult,
  type HrTeamAbsenceItem,
  type HrTeamLeaveCalendarApprovalStage,
  type HrTeamLeaveCalendarCapability,
  type HrTeamLeaveCalendarDepartmentOption,
  type HrTeamLeaveCalendarEntry,
  type HrTeamLeaveCalendarEntryStatus,
  type HrTeamLeaveCalendarOutTodayItem,
  type HrTeamLeaveCalendarReadInput,
  type HrTeamLeaveCalendarReadResult,
  type HrTeamLeaveCalendarStripDay,
  type HrTeamLeaveCalendarWorkLocationOption,
  type LocalizationPack,
  type OrgHolidayOverrideEntry,
} from '@ludy/kernel-contract';
import {
  computeCarryoverQ1Expiry,
  formatPayrollAmount,
  money,
  payrollCurrencyMinorUnits,
  toMoney,
} from '@ludy/l10n-vn';
import { DomainError, defineQuery, type QueryContext, type QueryDef } from '@ludy/kernel-runtime';
import {
  resolveEffectiveAttendanceBonusPolicy,
  type AttendanceBonusPolicyRow,
} from './attendance-pay.ts';
import { loadCompOffTotals, resolveScheduledHoursPerDay } from './comp-off.ts';
import { userOf } from './employees.ts';
import { loadHolidayOverrides } from './holidays.ts';
import { evaluateLeaveBalanceSummary, validateMonthlyLeaveBounds } from './leave.ts';
import { isoDate as iso } from './payroll-dates.ts';
import { resolveSelfEmployee, selfNotLinked, STAFF_ROLES } from './self-helpers.ts';
import { isSoleOwnerOrg } from './stage6b-shared.ts';
import { loadApprovedAbsencesInRange } from './team-directory.ts';
import { computeCoverageRiskLevel } from './team-manager-console.ts';

const DECIMAL_STR_RE = /^-?\d+(?:\.\d+)?$/;
const LEAVE_REQUEST_CALENDAR_LIMIT = 1000;
const CALENDAR_COMBINED_WINDOW_MAX_DAYS =
  HR_TEAM_ABSENCE_MAX_SPAN_DAYS + HR_TEAM_MANAGER_COVERAGE_DAYS;

function parsePositiveDecimal(raw: unknown): ReturnType<typeof money> | null {
  if (typeof raw !== 'string' || !DECIMAL_STR_RE.test(raw)) return null;
  const val = money(raw);
  return val.gt(0) ? val : null;
}

function parseNonNegativeDecimal(raw: unknown): ReturnType<typeof money> {
  if (typeof raw !== 'string' || !DECIMAL_STR_RE.test(raw)) return money('0');
  const val = money(raw);
  return val.gte(0) ? val : money('0');
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return obj && typeof obj === 'object' && !Array.isArray(obj)
    ? (obj as Record<string, unknown>)
    : null;
}

/**
 * Reconstructs the full monthly proratable regular pay basis from a caller's own latest published
 * `payroll_line` (`breakdown` + `inputs` + `run.working_days`) without ever reading
 * `payroll_employment` or unsealing encrypted fields.
 *
 * Returns `null` when pay basis is not monthly (hourly / piece-rate), when `paidDays <= 0`,
 * or when `breakdown.pay.baseWage` is unavailable.
 */
function reconstructMonthlyProratablePayFromPayslip(
  breakdownRaw: unknown,
  inputsRaw: unknown,
  workingDays: ReturnType<typeof money>,
): ReturnType<typeof money> | null {
  const inputsObj = parseJsonObject(inputsRaw);
  // Hourly and piece-rate employees are not subject to monthly unpaid-day proration.
  if (inputsObj) {
    if (inputsObj.workedHours !== null && inputsObj.workedHours !== undefined) return null;
    if (inputsObj.pieceCount !== null && inputsObj.pieceCount !== undefined) return null;
  }

  const breakdownObj = parseJsonObject(breakdownRaw);
  const payObj = breakdownObj ? parseJsonObject(breakdownObj.pay) : null;
  if (!payObj) return null;

  const basePaid = parsePositiveDecimal(payObj.baseWage);
  if (basePaid === null) return null;

  const unpaidDays = inputsObj ? parseNonNegativeDecimal(inputsObj.unpaidLeaveDays) : money('0');
  const notEmployedDays = inputsObj ? parseNonNegativeDecimal(inputsObj.daysNotEmployed) : money('0');
  const sicknessDays = inputsObj ? parseNonNegativeDecimal(inputsObj.sicknessBhxhDays) : money('0');
  const maternityDays = inputsObj ? parseNonNegativeDecimal(inputsObj.maternityBhxhDays) : money('0');
  const absentDays = unpaidDays.plus(notEmployedDays).plus(sicknessDays).plus(maternityDays);
  const paidDays = workingDays.minus(absentDays);
  if (!paidDays.gt(0)) return null;

  const fullBaseWage = paidDays.equals(workingDays)
    ? basePaid
    : basePaid.times(workingDays).div(paidDays);

  let proratableAllowancesFull = money('0');
  if (inputsObj && Array.isArray(inputsObj.allowances)) {
    for (const item of inputsObj.allowances) {
      const a = parseJsonObject(item);
      if (!a) continue;
      if (a.prorateWithBase === false || a.calcBasis === 'per_worked_day') continue;
      proratableAllowancesFull = proratableAllowancesFull.plus(parseNonNegativeDecimal(a.amount));
    }
  }

  const fullOtherRegular = inputsObj
    ? parseNonNegativeDecimal(inputsObj.otherRegularPay)
    : money('0');

  const total = fullBaseWage.plus(proratableAllowancesFull).plus(fullOtherRegular);
  return total.gt(0) ? total : null;
}

function formatDecimalTrim(val: ReturnType<typeof money>): string {
  const fixed = val.toDecimalPlaces(2).toFixed(2);
  const trimmed = fixed.replace(/\.?0+$/, '');
  return trimmed === '' || trimmed === '-0' ? '0' : trimmed;
}

function safeMinorUnits(currency: string): number {
  try {
    return payrollCurrencyMinorUnits(currency);
  } catch {
    return currency.toUpperCase() === 'VND' ? 0 : 2;
  }
}

function isoSpanDaysInclusive(startOn: string, endOn: string): number {
  const [sy, sm, sd] = startOn.split('-').map(Number) as [number, number, number];
  const [ey, em, ed] = endOn.split('-').map(Number) as [number, number, number];
  return Math.round((Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd)) / 86_400_000) + 1;
}

function addDaysLocalDate(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function enumerateDaysInclusive(startOn: string, endOn: string, maxDays = 180): string[] {
  if (endOn < startOn) return [];
  const days: string[] = [];
  let cursor = startOn;
  while (cursor <= endOn && days.length < maxDays) {
    days.push(cursor);
    cursor = addDaysLocalDate(cursor, 1);
  }
  return days;
}

function coveragePctFor(activeHeadcount: number, absentCount: number): number {
  if (activeHeadcount <= 0) return 100;
  const clampedOut = Math.min(activeHeadcount, Math.max(0, absentCount));
  return Math.max(0, Math.round(((activeHeadcount - clampedOut) / activeHeadcount) * 100));
}

function peakConcurrentEmployeesInRange(
  absences: ReadonlyArray<{ employeeId: string; startOn: string; endOn: string }>,
  rangeStart: string,
  rangeEnd: string,
): number {
  if (absences.length === 0 || rangeEnd < rangeStart) return 0;
  const days = enumerateDaysInclusive(rangeStart, rangeEnd, HR_TEAM_ABSENCE_MAX_SPAN_DAYS + 1);
  let peak = 0;
  for (const day of days) {
    const outIds = new Set<string>();
    for (const a of absences) {
      if (a.startOn <= day && a.endOn >= day) {
        outIds.add(a.employeeId);
      }
    }
    if (outIds.size > peak) peak = outIds.size;
  }
  return peak;
}

async function resolveSelfHireDate(
  trx: QueryContext['trx'],
  orgId: string,
  employeeId: string,
): Promise<string | null> {
  const { rows } = await sql<{ hire_date: Date | string | null }>`
    SELECT ludy_hr.self_hire_date(${orgId}::uuid, ${employeeId}::uuid) AS hire_date
  `.execute(trx);
  const raw = rows[0]?.hire_date ?? null;
  return raw === null ? null : iso(raw);
}

async function loadPendingCompOffReservedHours(
  trx: QueryContext['trx'],
  orgId: string,
  employeeId: string,
): Promise<ReturnType<typeof money>> {
  const { rows } = await sql<{ reserved: string }>`
    SELECT COALESCE(
      pg_catalog.sum(
        lr.days * COALESCE(ludy_hr.employee_scheduled_hours_per_day(lr.org_id, lr.employee_id, lr.start_on), 8)
      ),
      0
    )::text AS reserved
    FROM ludy_hr.leave_request lr
    WHERE lr.org_id = ${orgId}::uuid
      AND lr.employee_id = ${employeeId}::uuid
      AND lr.kind = 'comp_off'
      AND lr.status IN ('pending_l1', 'pending_final')
  `.execute(trx);
  return money(rows[0]?.reserved ?? '0').toDecimalPlaces(2);
}

async function readCallerLeScope(trx: QueryContext['trx']): Promise<string[]> {
  const { rows } = await sql<{ le_scope: string[] | null }>`
    SELECT ludy_kernel.ctx_le_scope() AS le_scope
  `.execute(trx);
  return rows[0]?.le_scope ?? [];
}

function isLeInScope(leScope: readonly string[], legalEntityId: string): boolean {
  if (leScope.includes('*')) return true;
  return leScope.includes(legalEntityId);
}

function collectEffectiveHolidaysInRange(
  startOn: string,
  endOn: string,
  overrides: readonly OrgHolidayOverrideEntry[],
  includeVietnamDefaults: boolean,
): HrEffectiveHolidayItem[] {
  const startYear = Number(startOn.slice(0, 4));
  const endYear = Number(endOn.slice(0, 4));
  const items: HrEffectiveHolidayItem[] = [];
  for (let year = startYear; year <= endYear; year += 1) {
    const yearItems = listEffectiveHolidaysForYear(year, overrides, { includeVietnamDefaults });
    for (const h of yearItems) {
      if (h.date >= startOn && h.date <= endOn) {
        items.push(h);
      }
    }
  }
  return items.sort((a, b) => a.date.localeCompare(b.date));
}

// ============================================================================
// 1. hr.self.leave.preview
// ============================================================================

export const selfLeavePreview = defineQuery({
  name: 'hr.self.leave.preview',
  input: zHrSelfLeavePreviewInput,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input: HrSelfLeavePreviewInput): Promise<HrSelfLeavePreviewResult> => {
    const parsed = zHrSelfLeavePreviewInput.parse(input);
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();
    if (emp.status !== 'active') {
      throw new DomainError(
        'HR_EMPLOYEE_ENDED',
        409,
        'Nhân viên này đã nghỉ việc, không thể xem trước đơn xin nghỉ mới',
      );
    }

    const month = parsed.startOn.slice(0, 7);
    const yearStr = parsed.startOn.slice(0, 4);
    const yearNum = Number(yearStr);
    const spanDays = isoSpanDaysInclusive(parsed.startOn, parsed.endOn);
    if (parsed.days !== undefined && money(parsed.days).greaterThan(String(spanDays))) {
      throw new DomainError(
        'HR_LEAVE_REQUEST_DAYS_EXCEED_SPAN',
        422,
        `Số ngày nghỉ (${parsed.days}) không được vượt quá ${spanDays} ngày trong khoảng đã chọn`,
      );
    }

    const [
      tenant,
      holidayOverrides,
      hireDate,
      leaveRows,
      carryoverRow,
      compOffTotals,
      pendingCompOffReserved,
      scheduledHoursPerDay,
      deptRows,
      deptApprovedAbsences,
      empLocationRow,
      latestPayslip,
      bonusPolicies,
    ] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['localization_pack', 'base_currency'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      loadHolidayOverrides(ctx.trx, ctx.orgId, emp.legal_entity_id, parsed.startOn, parsed.endOn),
      resolveSelfHireDate(ctx.trx, ctx.orgId, emp.id),
      ctx.trx
        .selectFrom('ludy_hr.payroll_leave_entry')
        .select(['id', 'employee_id', 'month', 'kind', 'days', 'approved'])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', emp.id)
        .where('month', '>=', `${yearStr}-01`)
        .where('month', '<=', `${yearStr}-12`)
        .orderBy('month', 'asc')
        .orderBy('kind', 'asc')
        .orderBy('id', 'asc')
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.leave_carryover_entry')
        .select(['carried_days', 'expires_on', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', emp.id)
        .where('to_year', '=', yearNum)
        .where('status', '!=', 'cancelled')
        .limit(1)
        .executeTakeFirst(),
      loadCompOffTotals(ctx.trx, ctx.orgId, emp.id),
      loadPendingCompOffReservedHours(ctx.trx, ctx.orgId, emp.id),
      resolveScheduledHoursPerDay(ctx.trx, ctx.orgId, emp.id, parsed.startOn),
      emp.department_id !== null
        ? sql<{ id: string; name: string; active_employees: number }>`
            SELECT id, name, active_employees
              FROM ludy_hr.team_org_chart_departments(${ctx.orgId}::uuid, ${emp.legal_entity_id}::uuid)
          `
            .execute(ctx.trx)
            .then((r) => r.rows)
        : Promise.resolve([]),
      emp.department_id !== null
        ? loadApprovedAbsencesInRange(
            ctx.trx,
            ctx.orgId,
            parsed.startOn,
            parsed.endOn,
            emp.legal_entity_id,
            emp.department_id,
          )
        : Promise.resolve([]),
      parsed.kind === 'unpaid_leave'
        ? ctx.trx
            .selectFrom('ludy_hr.payroll_employee')
            .select(['home_location_id'])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', emp.id)
            .where('erased_at', 'is', null)
            .executeTakeFirst()
        : Promise.resolve(undefined),
      ctx.trx
        .selectFrom('ludy_hr.payroll_line as l')
        .innerJoin('ludy_hr.payroll_run as r', (j) =>
          j.onRef('r.org_id', '=', 'l.org_id').onRef('r.id', '=', 'l.run_id'),
        )
        .select(['l.gross', 'l.breakdown', 'l.inputs', 'r.working_days', 'r.currency', 'r.month'])
        .where('l.org_id', '=', ctx.orgId)
        .where('l.employee_id', '=', emp.id)
        .where('l.kind', '=', 'pay')
        .where('l.status', '=', 'calculated')
        .where('r.status', 'in', ['approved', 'paid', 'closed'])
        .orderBy('r.month', 'desc')
        .orderBy('l.id', 'desc')
        .limit(1)
        .executeTakeFirst(),
      parsed.kind === 'unpaid_leave'
        ? ctx.trx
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
            .where('legal_entity_id', '=', emp.legal_entity_id)
            .where('active', '=', true)
            .execute()
        : Promise.resolve([]),
    ]);

    const includeVietnamDefaults = isVietnamPack(tenant);
    const localizationPack: LocalizationPack = includeVietnamDefaults ? 'vn' : 'global';
    const tenantCurrency = (
      tenant?.base_currency ?? (includeVietnamDefaults ? 'VND' : 'USD')
    ).toUpperCase();

    const workdaySummary = countEffectiveLeaveWorkdays(
      parsed.startOn,
      parsed.endOn,
      holidayOverrides,
      'mon_sat',
      includeVietnamDefaults,
    );
    const holidaysInRange = collectEffectiveHolidaysInRange(
      parsed.startOn,
      parsed.endOn,
      holidayOverrides,
      includeVietnamDefaults,
    );

    const requestedDaysDec =
      parsed.days !== undefined ? money(parsed.days) : money(String(workdaySummary.workdays));
    const requestedDaysStr = formatDecimalTrim(requestedDaysDec);

    if (requestedDaysDec.gt(0)) {
      validateMonthlyLeaveBounds({
        month,
        kind: parsed.kind,
        days: requestedDaysDec,
        hireDate,
        endedOn: emp.ended_on,
      });
    }

    // 1. Balance, Q1 carryover, and comp-off preview (strict decimal.js math).
    const entries: HrLeaveEntryView[] = leaveRows.map((r) => ({
      id: r.id,
      employeeId: r.employee_id,
      month: r.month,
      kind: r.kind as HrLeaveEntryView['kind'],
      days: toMoney(money(r.days)),
      approved: r.approved,
    }));

    const endedOn = emp.ended_on === null ? null : iso(emp.ended_on);
    const latestPayslipInputs = latestPayslip ? parseJsonObject(latestPayslip.inputs) : null;
    const rawLeaveCategory = latestPayslipInputs?.leaveCategory;
    const resolvedLeaveCategory: HrLeaveCategory =
      typeof rawLeaveCategory === 'string' &&
      (HR_LEAVE_CATEGORIES as readonly string[]).includes(rawLeaveCategory)
        ? (rawLeaveCategory as HrLeaveCategory)
        : 'standard';
    const resolvedStandardAnnualDays =
      typeof latestPayslipInputs?.standardAnnualDays === 'string' &&
      parsePositiveDecimal(latestPayslipInputs.standardAnnualDays) !== null
        ? latestPayslipInputs.standardAnnualDays
        : undefined;

    let beforeDaysStr: string | null = null;
    let afterDaysStr: string | null = null;
    let afterDaysDec: ReturnType<typeof money> | null = null;

    if (hireDate !== null) {
      const balance = evaluateLeaveBalanceSummary({
        year: yearStr,
        category: resolvedLeaveCategory,
        ...(resolvedStandardAnnualDays !== undefined
          ? { standardAnnualDays: resolvedStandardAnnualDays }
          : {}),
        hireDate,
        endedOn,
        entries,
      });
      const beforeDec = money(balance.signedBalanceDays);
      beforeDaysStr = formatDecimalTrim(beforeDec);
      afterDaysDec =
        parsed.kind === 'annual_leave' ? beforeDec.minus(requestedDaysDec) : beforeDec;
      afterDaysStr = formatDecimalTrim(afterDaysDec);
    }

    let carryoverUsedDays = '0';
    if (parsed.kind === 'annual_leave' && requestedDaysDec.gt(0)) {
      if (carryoverRow) {
        const expiresOn = iso(carryoverRow.expires_on);
        if (carryoverRow.status === 'committed' && parsed.startOn <= expiresOn) {
          const expiryMonth = expiresOn.slice(0, 7);
          let takenBeforeExpiry = money('0');
          for (const e of entries) {
            if (
              e.kind === 'annual_leave' &&
              e.approved &&
              e.month >= `${yearStr}-01` &&
              e.month <= expiryMonth
            ) {
              takenBeforeExpiry = takenBeforeExpiry.plus(money(e.days));
            }
          }
          const q1 = computeCarryoverQ1Expiry({
            carriedDays: carryoverRow.carried_days,
            takenAnnualDaysBeforeExpiry: formatDecimalTrim(takenBeforeExpiry),
          });
          const remainingCarried = money(q1.expiredDays);
          const used = requestedDaysDec.lte(remainingCarried) ? requestedDaysDec : remainingCarried;
          carryoverUsedDays = formatDecimalTrim(used);
        }
      } else {
        // Fallback when RLS restricts `leave_carryover_entry` to owner/admin: committed carry-over
        // is mirrored into `payroll_leave_entry` (`kind = 'opening_balance'`) which staff can read.
        let openingTotal = money('0');
        let takenQ1 = money('0');
        const defaultExpiryDate = `${yearStr}-${HR_CARRYOVER_DEFAULT_EXPIRY_MONTH_DAY}`;
        const defaultExpiryMonth = defaultExpiryDate.slice(0, 7);
        for (const e of entries) {
          if (e.kind === 'opening_balance' && e.approved) {
            openingTotal = openingTotal.plus(money(e.days));
          } else if (
            e.kind === 'annual_leave' &&
            e.approved &&
            e.month >= `${yearStr}-01` &&
            e.month <= defaultExpiryMonth
          ) {
            takenQ1 = takenQ1.plus(money(e.days));
          }
        }
        if (openingTotal.gt(0) && parsed.startOn <= defaultExpiryDate) {
          const q1 = computeCarryoverQ1Expiry({
            carriedDays: formatDecimalTrim(openingTotal),
            takenAnnualDaysBeforeExpiry: formatDecimalTrim(takenQ1),
          });
          const remainingCarried = money(q1.expiredDays);
          const used = requestedDaysDec.lte(remainingCarried) ? requestedDaysDec : remainingCarried;
          carryoverUsedDays = formatDecimalTrim(used);
        }
      }
    }

    const availableCompOff = money(compOffTotals.balanceHours)
      .minus(pendingCompOffReserved)
      .toDecimalPlaces(2);
    const compOffBeforeClamped = availableCompOff.lt(0) ? money('0') : availableCompOff;
    const compOffBeforeHours = formatDecimalTrim(compOffBeforeClamped);
    const requestedCompOffHours =
      parsed.kind === 'comp_off'
        ? requestedDaysDec.times(money(scheduledHoursPerDay)).toDecimalPlaces(2)
        : money('0');
    const compOffAfterHours =
      parsed.kind === 'comp_off'
        ? formatDecimalTrim(compOffBeforeClamped.minus(requestedCompOffHours).toDecimalPlaces(2))
        : compOffBeforeHours;

    let exceedsBalance = false;
    if (parsed.kind === 'annual_leave') {
      exceedsBalance = requestedDaysDec.gt(0) && afterDaysDec !== null && afterDaysDec.lt(0);
    } else if (parsed.kind === 'comp_off') {
      exceedsBalance = requestedCompOffHours.gt(0) && availableCompOff.lt(requestedCompOffHours);
    }

    // 2. Privacy-safe team overlap summary (ZERO peer kind/reason/BHXH exposure).
    const deptMeta =
      emp.department_id !== null
        ? deptRows.find((d) => d.id === emp.department_id) ?? null
        : null;
    const activeHeadcount = deptMeta ? Number(deptMeta.active_employees) : 0;
    const otherOverlaps = deptApprovedAbsences.filter((a) => a.employeeId !== emp.id);
    const overlappingMembers: HrSelfLeaveOverlapMember[] = otherOverlaps
      .map((a) => ({
        employeeId: a.employeeId,
        employeeName: a.employeeName,
        startOn: a.startOn,
        endOn: a.endOn,
        source: a.source,
      }))
      .sort(
        (a, b) =>
          a.startOn.localeCompare(b.startOn) ||
          a.endOn.localeCompare(b.endOn) ||
          a.employeeName.localeCompare(b.employeeName),
      );
    const distinctOverlappingIds = new Set(overlappingMembers.map((m) => m.employeeId));
    const peakApprovedOthers = peakConcurrentEmployeesInRange(
      overlappingMembers,
      parsed.startOn,
      parsed.endOn,
    );
    const coveragePctBefore = coveragePctFor(activeHeadcount, peakApprovedOthers);
    const coveragePctAfter =
      activeHeadcount > 0 ? coveragePctFor(activeHeadcount, peakApprovedOthers + 1) : 100;
    const riskLevel =
      activeHeadcount > 0 ? computeCoverageRiskLevel(activeHeadcount, peakApprovedOthers, 1) : 'normal';

    // 3. Payroll impact preview (self-select RLS payroll_line only, never payroll_employment).
    const currency = (latestPayslip?.currency ?? tenantCurrency).toUpperCase();
    const minorUnits = safeMinorUnits(currency);
    let impactKind: HrLeavePayrollImpactKind;
    let estimatedDeductionAmount: string | null = null;
    let dailyRateBasis: string | null = null;
    let attendanceBonusAtRisk = false;
    let noteCode: HrLeavePayrollImpactNoteCode;

    if (
      parsed.kind === 'annual_leave' ||
      parsed.kind === 'personal_paid' ||
      parsed.kind === 'comp_off'
    ) {
      impactKind = 'paid_no_deduction';
      estimatedDeductionAmount = formatPayrollAmount(money('0'), minorUnits);
      dailyRateBasis = null;
      attendanceBonusAtRisk = false;
      noteCode = 'paid_leave_no_deduction';
    } else if (parsed.kind === 'unpaid_leave') {
      impactKind = 'unpaid_prorata';
      const workingDays =
        latestPayslip?.working_days &&
        DECIMAL_STR_RE.test(latestPayslip.working_days) &&
        money(latestPayslip.working_days).gt(0)
          ? money(latestPayslip.working_days)
          : money(HR_DEFAULT_WORKING_DAYS);
      const proratableMonthlyPay = latestPayslip
        ? reconstructMonthlyProratablePayFromPayslip(
            latestPayslip.breakdown,
            latestPayslip.inputs,
            workingDays,
          )
        : null;
      if (latestPayslip && proratableMonthlyPay !== null && proratableMonthlyPay.gt(0)) {
        const dailyRate = proratableMonthlyPay.div(workingDays);
        const estimatedDeduction = proratableMonthlyPay.times(requestedDaysDec).div(workingDays);
        dailyRateBasis = formatPayrollAmount(dailyRate, minorUnits);
        estimatedDeductionAmount = formatPayrollAmount(estimatedDeduction, minorUnits);
        noteCode = 'unpaid_prorata_estimated';
      } else {
        dailyRateBasis = null;
        estimatedDeductionAmount = null;
        noteCode = 'unpaid_no_prior_payslip';
      }

      const resolvedBonus = resolveEffectiveAttendanceBonusPolicy(
        bonusPolicies as AttendanceBonusPolicyRow[],
        empLocationRow?.home_location_id ?? null,
        emp.department_id,
        month,
      );
      if (resolvedBonus && money(resolvedBonus.policy.bonus_amount).gt(0)) {
        let existingUnpaidMonth = money('0');
        for (const e of entries) {
          if (e.kind === 'unpaid_leave' && e.month === month) {
            existingUnpaidMonth = existingUnpaidMonth.plus(money(e.days));
          }
        }
        const totalUnpaidMonth = existingUnpaidMonth.plus(requestedDaysDec);
        const exceedsMaxUnpaid = totalUnpaidMonth.gt(
          money(resolvedBonus.policy.max_unpaid_leave_days),
        );
        const minWorkedDays =
          resolvedBonus.policy.min_worked_days !== null &&
          DECIMAL_STR_RE.test(resolvedBonus.policy.min_worked_days)
            ? money(resolvedBonus.policy.min_worked_days)
            : null;
        const belowMinWorkedDays =
          minWorkedDays !== null && workingDays.minus(totalUnpaidMonth).lt(minWorkedDays);
        attendanceBonusAtRisk = exceedsMaxUnpaid || belowMinWorkedDays;
      }
    } else if (localizationPack === 'vn') {
      impactKind = 'vn_bhxh_fund';
      estimatedDeductionAmount = null;
      dailyRateBasis = null;
      attendanceBonusAtRisk = false;
      noteCode = 'vn_bhxh_social_insurance_fund';
    } else {
      impactKind = 'global_statutory_or_unpaid';
      estimatedDeductionAmount = null;
      dailyRateBasis = null;
      attendanceBonusAtRisk = false;
      noteCode = 'global_statutory_or_unpaid_policy';
    }

    return {
      startOn: parsed.startOn,
      endOn: parsed.endOn,
      kind: parsed.kind,
      requestedDays: requestedDaysStr,
      effectiveWorkdays: workdaySummary.workdays,
      excludedHolidayCount: workdaySummary.excludedHolidayCount,
      compensatoryWorkdayCount: workdaySummary.compensatoryWorkdayCount,
      holidaysInRange,
      balancePreview: {
        beforeDays: beforeDaysStr,
        afterDays: afterDaysStr,
        carryoverUsedDays,
        compOffBeforeHours,
        compOffAfterHours,
        exceedsBalance,
      },
      teamOverlap: {
        departmentId: emp.department_id,
        departmentName: emp.department_name ?? deptMeta?.name ?? null,
        activeHeadcount,
        overlappingCount: distinctOverlappingIds.size,
        coveragePctBefore,
        coveragePctAfter,
        riskLevel,
        overlappingMembers,
      },
      payrollImpact: {
        localizationPack,
        currency,
        impactKind,
        estimatedDeductionAmount,
        dailyRateBasis,
        attendanceBonusAtRisk,
        noteCode,
      },
    };
  },
});

// ============================================================================
// 2. hr.team.leave_calendar.read
// ============================================================================

interface RawCalendarLeaveRow {
  id: string;
  legal_entity_id: string;
  employee_id: string;
  employee_name: string | null;
  department_id: string | null;
  department_name: string | null;
  start_on: Date | string;
  end_on: Date | string;
  kind: HrLeaveRequestKind;
  days: string;
  status: HrTeamLeaveCalendarEntryStatus;
  reason: string | null;
}

interface RawDeptMeta {
  id: string;
  legal_entity_id: string;
  name: string;
  code: string | null;
  manager_user_id: string | null;
  active_employees: number;
}

function delegationScopeKey(delegatorUserId: string, legalEntityId: string): string {
  return `${delegatorUserId}:${legalEntityId}`;
}

export const teamLeaveCalendarRead = defineQuery({
  name: 'hr.team.leave_calendar.read',
  input: zHrTeamLeaveCalendarReadInput,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (
    ctx,
    input: HrTeamLeaveCalendarReadInput,
  ): Promise<HrTeamLeaveCalendarReadResult> => {
    const parsed = zHrTeamLeaveCalendarReadInput.parse(input);
    const callerUserId = userOf(ctx.actor);
    const roleRaw: MemberRole | null | undefined = ctx.role;
    if (!roleRaw || roleRaw === 'viewer') {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Người xem (viewer) không có quyền truy cập lịch nghỉ phép của nhóm',
      );
    }
    const role = roleRaw as 'owner' | 'admin' | 'member';
    const isAdmin = role === 'owner' || role === 'admin';

    const spanDays = isoSpanDaysInclusive(parsed.startOn, parsed.endOn);
    if (spanDays > HR_TEAM_ABSENCE_MAX_SPAN_DAYS) {
      throw new DomainError(
        'HR_ABSENCE_RANGE_TOO_LONG',
        422,
        `Khoảng thời gian xem lịch nghỉ phép tối đa ${HR_TEAM_ABSENCE_MAX_SPAN_DAYS} ngày`,
      );
    }

    if (parsed.workLocationId !== undefined && !isAdmin) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ quản trị viên mới lọc lịch nghỉ theo chi nhánh được',
      );
    }

    const leScope = await readCallerLeScope(ctx.trx);
    if (parsed.legalEntityId !== undefined && !isLeInScope(leScope, parsed.legalEntityId)) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền truy cập pháp nhân này');
    }

    const todayVn = vietnamToday(new Date());
    const stripEnd = addDaysLocalDate(todayVn, HR_TEAM_MANAGER_COVERAGE_DAYS - 1);
    const minWindowStart = parsed.startOn < todayVn ? parsed.startOn : todayVn;
    const maxWindowEnd = parsed.endOn > stripEnd ? parsed.endOn : stripEnd;
    // Merge calendar and 14-day strip windows into a single DB scan only when close enough to stay bounded;
    // for distant past/future months, issue two bounded parallel queries so LIMIT/scans never truncate either window.
    const queryRanges: ReadonlyArray<{ start: string; end: string }> =
      isoSpanDaysInclusive(minWindowStart, maxWindowEnd) <= CALENDAR_COMBINED_WINDOW_MAX_DAYS
        ? [{ start: minWindowStart, end: maxWindowEnd }]
        : [
            { start: parsed.startOn, end: parsed.endOn },
            { start: todayVn, end: stripEnd },
          ];

    const [
      tenant,
      callerEmp,
      soleOwner,
      hasTeamVisRow,
      activeDelegations,
      directDepts,
      orgChartDepts,
    ] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['localization_pack'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId),
      role === 'owner'
        ? isSoleOwnerOrg(ctx.trx, ctx.orgId, callerUserId, role)
        : Promise.resolve(false),
      sql<{ allowed: boolean }>`
        SELECT ludy_hr.has_team_visibility(${ctx.orgId}::uuid, ${parsed.legalEntityId ?? null}::uuid) AS allowed
      `
        .execute(ctx.trx)
        .then((r) => r.rows[0]?.allowed === true),
      !isAdmin
        ? ctx.trx
            .selectFrom('ludy_hr.approval_delegation')
            .select(['id', 'legal_entity_id', 'delegator_user_id'])
            .where('org_id', '=', ctx.orgId)
            .where('delegate_user_id', '=', callerUserId)
            .where('status', '=', 'active')
            .where('scope', '=', 'hr_operational')
            .where('starts_on', '<=', todayVn)
            .where('ends_on', '>=', todayVn)
            .execute()
        : Promise.resolve([]),
      !isAdmin
        ? ctx.trx
            .selectFrom('ludy_hr.department')
            .select(['id', 'legal_entity_id', 'name', 'code', 'manager_user_id'])
            .where('org_id', '=', ctx.orgId)
            .where('archived_at', 'is', null)
            .orderBy('name', 'asc')
            .orderBy('id', 'asc')
            .execute()
        : Promise.resolve([]),
      sql<RawDeptMeta>`
        SELECT id, legal_entity_id, name, code, manager_user_id, active_employees
          FROM ludy_hr.team_org_chart_departments(${ctx.orgId}::uuid, ${parsed.legalEntityId ?? null}::uuid)
      `
        .execute(ctx.trx)
        .then((r) => r.rows),
    ]);

    const includeVietnamDefaults = isVietnamPack(tenant);
    const localizationPack: LocalizationPack = includeVietnamDefaults ? 'vn' : 'global';

    // Determine managed & delegated departments for `member` (respecting le_scope and optional legalEntityId).
    const managedDeptIds = new Set<string>();
    const scopedOrgChartDepts = orgChartDepts.filter(
      (d) =>
        isLeInScope(leScope, d.legal_entity_id) &&
        (parsed.legalEntityId === undefined || d.legal_entity_id === parsed.legalEntityId),
    );
    const allDeptMap = new Map<string, RawDeptMeta>();
    for (const d of scopedOrgChartDepts) {
      allDeptMap.set(d.id, d);
    }

    if (!isAdmin) {
      const delegationKeys = new Set<string>();
      for (const del of activeDelegations) {
        if (!isLeInScope(leScope, del.legal_entity_id)) continue;
        if (parsed.legalEntityId !== undefined && del.legal_entity_id !== parsed.legalEntityId) {
          continue;
        }
        delegationKeys.add(delegationScopeKey(del.delegator_user_id, del.legal_entity_id));
      }

      for (const d of directDepts) {
        if (!isLeInScope(leScope, d.legal_entity_id)) continue;
        if (parsed.legalEntityId !== undefined && d.legal_entity_id !== parsed.legalEntityId) {
          continue;
        }
        if (!allDeptMap.has(d.id)) {
          allDeptMap.set(d.id, {
            id: d.id,
            legal_entity_id: d.legal_entity_id,
            name: d.name,
            code: d.code,
            manager_user_id: d.manager_user_id,
            active_employees: 0,
          });
        }
      }

      for (const d of allDeptMap.values()) {
        if (d.manager_user_id === callerUserId) {
          managedDeptIds.add(d.id);
        } else if (
          d.manager_user_id &&
          delegationKeys.has(delegationScopeKey(d.manager_user_id, d.legal_entity_id))
        ) {
          managedDeptIds.add(d.id);
        }
      }

      // Unlinked non-manager delegate fallback: discover delegated departments via shift_visible_employees.
      if (!hasTeamVisRow && managedDeptIds.size === 0 && activeDelegations.length > 0) {
        const delegationLeIds = [
          ...new Set(
            activeDelegations
              .filter(
                (d) =>
                  isLeInScope(leScope, d.legal_entity_id) &&
                  (parsed.legalEntityId === undefined || d.legal_entity_id === parsed.legalEntityId),
              )
              .map((d) => d.legal_entity_id),
          ),
        ];
        for (const leId of delegationLeIds) {
          const { rows: visibleRows } = await sql<{
            id: string;
            legal_entity_id: string;
            department_id: string | null;
            status: string;
          }>`
            SELECT id, legal_entity_id, department_id, status
              FROM ludy_hr.shift_visible_employees(${ctx.orgId}::uuid, ${leId}::uuid)
          `.execute(ctx.trx);
          const headcountByDept = new Map<string, number>();
          for (const empRow of visibleRows) {
            if (empRow.department_id && empRow.status === 'active') {
              headcountByDept.set(
                empRow.department_id,
                (headcountByDept.get(empRow.department_id) ?? 0) + 1,
              );
            }
          }
          const candidateDeptIds = [...headcountByDept.keys()];
          if (candidateDeptIds.length === 0) continue;
          const deptRows = await ctx.trx
            .selectFrom('ludy_hr.department')
            .select(['id', 'legal_entity_id', 'name', 'code', 'manager_user_id'])
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', candidateDeptIds)
            .where('archived_at', 'is', null)
            .execute();
          for (const d of deptRows) {
            if (
              d.legal_entity_id === leId &&
              d.manager_user_id &&
              delegationKeys.has(delegationScopeKey(d.manager_user_id, leId))
            ) {
              managedDeptIds.add(d.id);
              allDeptMap.set(d.id, {
                id: d.id,
                legal_entity_id: d.legal_entity_id,
                name: d.name,
                code: d.code,
                manager_user_id: d.manager_user_id,
                active_employees: headcountByDept.get(d.id) ?? 0,
              });
            }
          }
        }
      }
    }

    const viewerCapability: HrTeamLeaveCalendarCapability = isAdmin
      ? 'hr_admin'
      : managedDeptIds.size > 0
        ? 'l1_manager'
        : 'staff_peer';

    if (!isAdmin && !hasTeamVisRow && managedDeptIds.size === 0) {
      throw selfNotLinked();
    }
    if (
      !isAdmin &&
      !hasTeamVisRow &&
      parsed.departmentId !== undefined &&
      !managedDeptIds.has(parsed.departmentId)
    ) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Bạn không có quyền xem lịch nghỉ của phòng ban này',
      );
    }

    // For unlinked direct managers & delegates, load accurate active headcount per managed dept
    // and collect active employee IDs via shift_visible_employees (without querying payroll_employee directly).
    const unlinkedActiveEmpIds = new Set<string>();
    if (!isAdmin && !hasTeamVisRow && managedDeptIds.size > 0) {
      const managedLeIds = [
        ...new Set(
          [...managedDeptIds]
            .map((id) => allDeptMap.get(id)?.legal_entity_id)
            .filter((leId): leId is string => leId !== undefined),
        ),
      ];
      for (const leId of managedLeIds) {
        const { rows: visibleRows } = await sql<{
          id: string;
          department_id: string | null;
          status: string;
        }>`
          SELECT id, department_id, status
            FROM ludy_hr.shift_visible_employees(${ctx.orgId}::uuid, ${leId}::uuid)
        `.execute(ctx.trx);
        const counts = new Map<string, number>();
        for (const empRow of visibleRows) {
          if (empRow.status === 'active') {
            unlinkedActiveEmpIds.add(empRow.id);
            if (empRow.department_id) {
              counts.set(empRow.department_id, (counts.get(empRow.department_id) ?? 0) + 1);
            }
          }
        }
        for (const [deptId, count] of counts) {
          const meta = allDeptMap.get(deptId);
          if (meta && meta.active_employees === 0) {
            meta.active_employees = count;
          }
        }
      }
    }

    // Admin work locations + optional branch employee scope.
    let workLocations: HrTeamLeaveCalendarWorkLocationOption[] = [];
    let branchEmployeeIds: Set<string> | null = null;
    const branchHeadcountByDept = new Map<string, number>();
    let branchTotalHeadcount = 0;

    if (isAdmin) {
      let locQ = ctx.trx
        .selectFrom('ludy_hr.work_location')
        .select(['id', 'legal_entity_id', 'name', 'code', 'archived_at'])
        .where('org_id', '=', ctx.orgId)
        .orderBy('name', 'asc')
        .orderBy('id', 'asc');
      if (parsed.legalEntityId !== undefined) {
        locQ = locQ.where('legal_entity_id', '=', parsed.legalEntityId);
      }
      const locRows = (await locQ.execute()).filter((loc) =>
        isLeInScope(leScope, loc.legal_entity_id),
      );
      workLocations = locRows
        .filter((loc) => loc.archived_at === null)
        .map((loc) => ({
          id: loc.id,
          legalEntityId: loc.legal_entity_id,
          name: loc.name,
          code: loc.code,
        }));

      if (parsed.workLocationId !== undefined) {
        const exists = locRows.some((loc) => loc.id === parsed.workLocationId);
        if (!exists) {
          throw new DomainError(
            'HR_WORK_LOCATION_NOT_FOUND',
            404,
            'Không tìm thấy chi nhánh này',
          );
        }
        let branchEmpQ = ctx.trx
          .selectFrom('ludy_hr.payroll_employee')
          .select(['id', 'department_id', 'legal_entity_id'])
          .where('org_id', '=', ctx.orgId)
          .where('home_location_id', '=', parsed.workLocationId)
          .where('status', '=', 'active')
          .where('erased_at', 'is', null);
        if (parsed.legalEntityId !== undefined) {
          branchEmpQ = branchEmpQ.where('legal_entity_id', '=', parsed.legalEntityId);
        }
        if (parsed.departmentId !== undefined) {
          branchEmpQ = branchEmpQ.where('department_id', '=', parsed.departmentId);
        }
        const branchEmps = (await branchEmpQ.execute()).filter((e) =>
          isLeInScope(leScope, e.legal_entity_id),
        );
        branchEmployeeIds = new Set<string>();
        for (const e of branchEmps) {
          branchEmployeeIds.add(e.id);
          branchTotalHeadcount += 1;
          if (e.department_id) {
            branchHeadcountByDept.set(
              e.department_id,
              (branchHeadcountByDept.get(e.department_id) ?? 0) + 1,
            );
          }
        }
      }
    }

    // Determine holiday legal entity for org_holiday_override lookup (strictly within le_scope).
    const selectedWorkLocationLeId =
      parsed.workLocationId !== undefined
        ? (workLocations.find((w) => w.id === parsed.workLocationId)?.legalEntityId ?? null)
        : null;
    const scopedCallerLeId =
      callerEmp?.legal_entity_id && isLeInScope(leScope, callerEmp.legal_entity_id)
        ? callerEmp.legal_entity_id
        : null;
    let holidayLeId: string | null =
      parsed.legalEntityId ??
      selectedWorkLocationLeId ??
      scopedCallerLeId ??
      scopedOrgChartDepts[0]?.legal_entity_id ??
      workLocations[0]?.legalEntityId ??
      null;
    if (holidayLeId === null) {
      const candidateLes = await ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .orderBy('is_default', 'desc')
        .orderBy('id', 'asc')
        .execute();
      holidayLeId = candidateLes.find((le) => isLeInScope(leScope, le.id))?.id ?? null;
    }

    const callerEmpId = callerEmp?.id ?? null;

    // Batch-load approved absences, authorized leave_request rows, holidays, and active headcount.
    const shouldQueryLeaveRequests =
      isAdmin || managedDeptIds.size > 0 || callerEmpId !== null;

    const loadAuthorizedLeaveRequestsForRange = async (
      rangeStart: string,
      rangeEnd: string,
    ): Promise<RawCalendarLeaveRow[]> => {
      if (!shouldQueryLeaveRequests) return [];
      let q = ctx.trx
        .selectFrom('ludy_hr.leave_request as r')
        .leftJoin('ludy_hr.department as d', (j) =>
          j.onRef('d.org_id', '=', 'r.org_id').onRef('d.id', '=', 'r.department_id'),
        )
        .select([
          'r.id',
          'r.legal_entity_id',
          'r.employee_id',
          sql<string | null>`ludy_hr.leave_request_employee_name(r.org_id, r.id)`.as(
            'employee_name',
          ),
          'r.department_id',
          'd.name as department_name',
          'r.start_on',
          'r.end_on',
          'r.kind',
          'r.days',
          'r.status',
          'r.reason',
        ])
        .where('r.org_id', '=', ctx.orgId)
        .where('r.status', 'in', ['approved', 'pending_l1', 'pending_final'])
        .where('r.start_on', '<=', rangeEnd)
        .where('r.end_on', '>=', rangeStart);

      if (parsed.legalEntityId !== undefined) {
        q = q.where('r.legal_entity_id', '=', parsed.legalEntityId);
      }
      if (parsed.departmentId !== undefined) {
        q = q.where('r.department_id', '=', parsed.departmentId);
      }

      if (viewerCapability === 'staff_peer') {
        if (callerEmpId === null) return [];
        q = q.where('r.employee_id', '=', callerEmpId);
      } else if (viewerCapability === 'l1_manager') {
        const managedArr = [...managedDeptIds];
        q = q.where((eb) => {
          const parts = [];
          if (managedArr.length > 0) parts.push(eb('r.department_id', 'in', managedArr));
          if (callerEmpId !== null) parts.push(eb('r.employee_id', '=', callerEmpId));
          return eb.or(parts);
        });
      }

      const rows = await q
        .orderBy('r.start_on', 'asc')
        .orderBy('r.end_on', 'asc')
        .orderBy('r.id', 'asc')
        .limit(LEAVE_REQUEST_CALENDAR_LIMIT)
        .execute();

      return (rows as RawCalendarLeaveRow[]).filter(
        (r) => r.employee_name !== null && isLeInScope(leScope, r.legal_entity_id),
      );
    };

    const [
      approvedChunks,
      leaveChunks,
      holidayChunks,
      directoryHeadcount,
    ] = await Promise.all([
      isAdmin || hasTeamVisRow
        ? Promise.all(
            queryRanges.map((r) =>
              loadApprovedAbsencesInRange(
                ctx.trx,
                ctx.orgId,
                r.start,
                r.end,
                parsed.legalEntityId ?? null,
                parsed.departmentId ?? null,
              ),
            ),
          )
        : Promise.resolve([] as HrTeamAbsenceItem[][]),
      Promise.all(queryRanges.map((r) => loadAuthorizedLeaveRequestsForRange(r.start, r.end))),
      holidayLeId !== null
        ? Promise.all(
            queryRanges.map((r) =>
              loadHolidayOverrides(ctx.trx, ctx.orgId, holidayLeId, r.start, r.end),
            ),
          )
        : Promise.resolve([] as OrgHolidayOverrideEntry[][]),
      parsed.workLocationId === undefined &&
      parsed.departmentId === undefined &&
      (isAdmin || hasTeamVisRow)
        ? sql<{ cnt: number }>`
            SELECT COUNT(*)::int AS cnt
              FROM ludy_hr.team_directory_list(${ctx.orgId}::uuid, ${parsed.legalEntityId ?? null}::uuid)
          `
            .execute(ctx.trx)
            .then((r) => Number(r.rows[0]?.cnt ?? 0))
        : Promise.resolve(null),
    ]);

    const approvedByKey = new Map<string, HrTeamAbsenceItem>();
    for (const chunk of approvedChunks) {
      for (const a of chunk) {
        approvedByKey.set(`${a.source}:${a.requestId}`, a);
      }
    }

    const leaveById = new Map<string, RawCalendarLeaveRow>();
    for (const chunk of leaveChunks) {
      for (const r of chunk) {
        leaveById.set(r.id, r);
      }
    }
    const rawLeaveRequests = [...leaveById.values()];

    // When a visible pending managed request crosses the calendar window edge, load approved
    // absences in the bounded overhang(s) so `teammateOverlaps` and `coverageBeforePct`/`AfterPct`
    // reflect the full request span rather than truncating at [startOn, endOn].
    const overhangRanges: Array<{ start: string; end: string }> = [];
    if (parsed.includePending && viewerCapability !== 'staff_peer') {
      let minBeforeStart: string | null = null;
      let maxAfterEnd: string | null = null;
      for (const r of rawLeaveRequests) {
        if (r.status !== 'pending_l1' && r.status !== 'pending_final') continue;
        const isManagedPending =
          isAdmin || (r.department_id !== null && managedDeptIds.has(r.department_id));
        if (!isManagedPending) continue;
        const rStart = iso(r.start_on);
        const rEnd = iso(r.end_on);
        if (rStart > parsed.endOn || rEnd < parsed.startOn) continue;
        if (rStart < parsed.startOn && (minBeforeStart === null || rStart < minBeforeStart)) {
          minBeforeStart = rStart;
        }
        if (rEnd > parsed.endOn && (maxAfterEnd === null || rEnd > maxAfterEnd)) {
          maxAfterEnd = rEnd;
        }
      }
      if (minBeforeStart !== null) {
        overhangRanges.push({
          start: minBeforeStart,
          end: addDaysLocalDate(parsed.startOn, -1),
        });
      }
      if (maxAfterEnd !== null) {
        overhangRanges.push({
          start: addDaysLocalDate(parsed.endOn, 1),
          end: maxAfterEnd,
        });
      }
    }

    if (overhangRanges.length > 0 && (isAdmin || hasTeamVisRow)) {
      const overhangApprovedChunks = await Promise.all(
        overhangRanges.map((r) =>
          loadApprovedAbsencesInRange(
            ctx.trx,
            ctx.orgId,
            r.start,
            r.end,
            parsed.legalEntityId ?? null,
            parsed.departmentId ?? null,
          ),
        ),
      );
      for (const chunk of overhangApprovedChunks) {
        for (const a of chunk) {
          approvedByKey.set(`${a.source}:${a.requestId}`, a);
        }
      }
    }
    const rawApprovedAbsences = [...approvedByKey.values()];

    const holidayOverrideByDate = new Map<string, OrgHolidayOverrideEntry>();
    for (const chunk of holidayChunks) {
      for (const ov of chunk) {
        holidayOverrideByDate.set(ov.overrideDate, ov);
      }
    }
    const holidayOverrides = [...holidayOverrideByDate.values()];

    // Filter approved absences by le_scope and optional branch filter.
    const scopedApprovedAbsences = rawApprovedAbsences.filter((a) => {
      if (!isLeInScope(leScope, a.legalEntityId)) return false;
      if (branchEmployeeIds !== null && !branchEmployeeIds.has(a.employeeId)) return false;
      return true;
    });

    // Filter leave_request rows by optional branch filter.
    const scopedLeaveRequests =
      branchEmployeeIds !== null
        ? rawLeaveRequests.filter((r) => branchEmployeeIds.has(r.employee_id))
        : rawLeaveRequests;

    // For unlinked L1 manager/delegate without team_approved_absences visibility, derive approved
    // absences from their managed leave_request + business_trip_request rows (including any
    // pending-request overhangs) so coverage, overlaps, and out-today stay accurate.
    let effectiveApprovedAbsences: HrTeamAbsenceItem[];
    if (scopedApprovedAbsences.length > 0 || isAdmin || hasTeamVisRow) {
      effectiveApprovedAbsences = scopedApprovedAbsences;
    } else {
      const fallbackRanges = [...queryRanges, ...overhangRanges];
      const managedIds = [...managedDeptIds];
      const fallbackByKey = new Map<string, HrTeamAbsenceItem>();

      for (const r of scopedLeaveRequests) {
        if (r.status !== 'approved') continue;
        if (!unlinkedActiveEmpIds.has(r.employee_id)) continue;
        fallbackByKey.set(`leave:${r.id}`, {
          requestId: r.id,
          source: 'leave',
          legalEntityId: r.legal_entity_id,
          employeeId: r.employee_id,
          employeeName: r.employee_name ?? '',
          departmentId: r.department_id,
          departmentName: r.department_name,
          startOn: iso(r.start_on),
          endOn: iso(r.end_on),
          days: formatDecimalTrim(money(r.days)),
        });
      }

      if (managedIds.length > 0) {
        const [overhangLeaves, tripChunks] = await Promise.all([
          overhangRanges.length > 0
            ? Promise.all(
                overhangRanges.map((r) => loadAuthorizedLeaveRequestsForRange(r.start, r.end)),
              )
            : Promise.resolve([] as RawCalendarLeaveRow[][]),
          Promise.all(
            fallbackRanges.map((r) => {
              // Do NOT join payroll_employee directly: member RLS restricts payroll_employee
              // to self only. Resolve names via the authorized SECURITY DEFINER helper and
              // enforce active-employee filtering via unlinkedActiveEmpIds (shift_visible_employees).
              let tq = ctx.trx
                .selectFrom('ludy_hr.business_trip_request as t')
                .leftJoin('ludy_hr.department as d', (join) =>
                  join.onRef('d.org_id', '=', 't.org_id').onRef('d.id', '=', 't.department_id'),
                )
                .select([
                  't.id',
                  't.legal_entity_id',
                  't.employee_id',
                  't.department_id',
                  't.start_on',
                  't.end_on',
                  sql<string | null>`ludy_hr.hr_stage6b_request_employee_name(t.org_id, 'business_trip', t.id)`.as(
                    'employee_name',
                  ),
                  'd.name as department_name',
                ])
                .where('t.org_id', '=', ctx.orgId)
                .where('t.status', '=', 'approved')
                .where('t.department_id', 'in', managedIds)
                .where('t.start_on', '<=', r.end)
                .where('t.end_on', '>=', r.start);
              if (parsed.legalEntityId !== undefined) {
                tq = tq.where('t.legal_entity_id', '=', parsed.legalEntityId);
              }
              if (parsed.departmentId !== undefined) {
                tq = tq.where('t.department_id', '=', parsed.departmentId);
              }
              return tq.limit(LEAVE_REQUEST_CALENDAR_LIMIT).execute();
            }),
          ),
        ]);

        for (const chunk of overhangLeaves) {
          for (const r of chunk) {
            if (r.status !== 'approved') continue;
            if (!unlinkedActiveEmpIds.has(r.employee_id)) continue;
            if (branchEmployeeIds !== null && !branchEmployeeIds.has(r.employee_id)) continue;
            fallbackByKey.set(`leave:${r.id}`, {
              requestId: r.id,
              source: 'leave',
              legalEntityId: r.legal_entity_id,
              employeeId: r.employee_id,
              employeeName: r.employee_name ?? '',
              departmentId: r.department_id,
              departmentName: r.department_name,
              startOn: iso(r.start_on),
              endOn: iso(r.end_on),
              days: formatDecimalTrim(money(r.days)),
            });
          }
        }
        for (const chunk of tripChunks) {
          for (const t of chunk) {
            if (t.employee_name === null) continue;
            if (!unlinkedActiveEmpIds.has(t.employee_id)) continue;
            if (!isLeInScope(leScope, t.legal_entity_id)) continue;
            if (branchEmployeeIds !== null && !branchEmployeeIds.has(t.employee_id)) continue;
            const s = iso(t.start_on);
            const e = iso(t.end_on);
            fallbackByKey.set(`trip:${t.id}`, {
              requestId: t.id,
              source: 'trip',
              legalEntityId: t.legal_entity_id,
              employeeId: t.employee_id,
              employeeName: t.employee_name,
              departmentId: t.department_id,
              departmentName: t.department_name,
              startOn: s,
              endOn: e,
              days: String(isoSpanDaysInclusive(s, e)),
            });
          }
        }
      }

      effectiveApprovedAbsences = [...fallbackByKey.values()];
    }

    // For hr_admin, batch-load home_location_id for all employees appearing in entries.
    const employeeWorkLocationById = new Map<string, string | null>();
    if (isAdmin) {
      const empIds = [
        ...new Set([
          ...effectiveApprovedAbsences.map((a) => a.employeeId),
          ...scopedLeaveRequests.map((r) => r.employee_id),
        ]),
      ];
      if (empIds.length > 0) {
        const locMappings = await ctx.trx
          .selectFrom('ludy_hr.payroll_employee')
          .select(['id', 'home_location_id'])
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', empIds)
          .where('erased_at', 'is', null)
          .execute();
        for (const row of locMappings) {
          employeeWorkLocationById.set(row.id, row.home_location_id);
        }
      }
    }

    // Department options & active headcount lookup.
    const visibleDeptMetas = [...allDeptMap.values()]
      .filter((d) => isAdmin || hasTeamVisRow || managedDeptIds.has(d.id))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

    const deptHeadcountById = new Map<string, number>();
    for (const d of visibleDeptMetas) {
      deptHeadcountById.set(d.id, Number(d.active_employees));
    }

    const departments: HrTeamLeaveCalendarDepartmentOption[] = visibleDeptMetas.map((d) => ({
      id: d.id,
      legalEntityId: d.legal_entity_id,
      name: d.name,
      code: d.code,
      activeHeadcount:
        branchEmployeeIds !== null
          ? (branchHeadcountByDept.get(d.id) ?? 0)
          : Number(d.active_employees),
      isManaged: isAdmin || managedDeptIds.has(d.id),
    }));

    const totalActiveHeadcount =
      branchEmployeeIds !== null
        ? branchTotalHeadcount
        : parsed.departmentId !== undefined
          ? (deptHeadcountById.get(parsed.departmentId) ?? 0)
          : directoryHeadcount !== null
            ? directoryHeadcount
            : visibleDeptMetas.reduce((acc, d) => acc + Number(d.active_employees), 0);

    // Holidays for calendar window and 14-day strip (computed strictly over bounded ranges).
    const holidays = collectEffectiveHolidaysInRange(
      parsed.startOn,
      parsed.endOn,
      holidayOverrides,
      includeVietnamDefaults,
    );
    const stripHolidays = collectEffectiveHolidaysInRange(
      todayVn,
      stripEnd,
      holidayOverrides,
      includeVietnamDefaults,
    );
    const holidayKindByDate = new Map<string, HrHolidayOverrideKind>();
    for (const h of stripHolidays) {
      holidayKindByDate.set(h.date, h.kind);
    }

    // Who is out today (approved absences active on todayVn, strictly privacy-safe).
    const whoIsOutToday: HrTeamLeaveCalendarOutTodayItem[] = effectiveApprovedAbsences
      .filter((a) => a.startOn <= todayVn && a.endOn >= todayVn)
      .map((a) => ({
        requestId: a.requestId,
        source: a.source,
        employeeId: a.employeeId,
        employeeName: a.employeeName,
        departmentId: a.departmentId,
        departmentName: a.departmentName,
        startOn: a.startOn,
        endOn: a.endOn,
        days: formatDecimalTrim(money(a.days)),
        isSelf: callerEmpId !== null && a.employeeId === callerEmpId,
      }))
      .sort(
        (a, b) =>
          a.employeeName.localeCompare(b.employeeName) ||
          a.startOn.localeCompare(b.startOn) ||
          a.requestId.localeCompare(b.requestId),
      );

    // Authorized pending requests for 14-day strip and entries.
    const authorizedPendingRows = scopedLeaveRequests.filter(
      (r) => r.status === 'pending_l1' || r.status === 'pending_final',
    );

    // 14-day coverage strip starting at todayVn.
    const next14DaysStrip: HrTeamLeaveCalendarStripDay[] = [];
    for (let offset = 0; offset < HR_TEAM_MANAGER_COVERAGE_DAYS; offset += 1) {
      const date = addDaysLocalDate(todayVn, offset);
      const approvedIds = new Set<string>();
      for (const a of effectiveApprovedAbsences) {
        if (a.startOn <= date && a.endOn >= date) {
          approvedIds.add(a.employeeId);
        }
      }
      const pendingIds = new Set<string>();
      for (const r of authorizedPendingRows) {
        const s = iso(r.start_on);
        const e = iso(r.end_on);
        if (s <= date && e >= date && !approvedIds.has(r.employee_id)) {
          pendingIds.add(r.employee_id);
        }
      }
      const approvedCount = approvedIds.size;
      const pendingCount = pendingIds.size;
      const coveragePct = coveragePctFor(totalActiveHeadcount, approvedCount);
      const projectedCoveragePct = coveragePctFor(
        totalActiveHeadcount,
        approvedCount + pendingCount,
      );
      const riskLevel = computeCoverageRiskLevel(
        totalActiveHeadcount,
        approvedCount,
        pendingCount,
      );
      const hKind = holidayKindByDate.get(date);
      next14DaysStrip.push({
        date,
        activeHeadcount: totalActiveHeadcount,
        approvedCount,
        pendingCount,
        coveragePct,
        projectedCoveragePct,
        riskLevel,
        isHoliday: hKind === 'holiday',
        isCompensatoryWorkday: hKind === 'compensatory_workday',
      });
    }

    // Build role-differentiated calendar entries within [startOn, endOn].
    const entries: HrTeamLeaveCalendarEntry[] = [];
    const seenLeaveIds = new Set<string>();

    for (const r of scopedLeaveRequests) {
      const rStart = iso(r.start_on);
      const rEnd = iso(r.end_on);
      if (rStart > parsed.endOn || rEnd < parsed.startOn) continue;

      const isPending = r.status === 'pending_l1' || r.status === 'pending_final';
      if (isPending && !parsed.includePending) continue;

      const isSelf = callerEmpId !== null && r.employee_id === callerEmpId;
      const isManagedRow =
        isAdmin ||
        (viewerCapability === 'l1_manager' &&
          r.department_id !== null &&
          managedDeptIds.has(r.department_id));

      // Defensive privacy guard: non-managed non-self rows never leak privileged fields.
      if (!isManagedRow && !isSelf) continue;

      seenLeaveIds.add(r.id);

      let approvalStage: HrTeamLeaveCalendarApprovalStage | null =
        r.status === 'pending_l1'
          ? 'l1'
          : r.status === 'pending_final'
            ? 'final'
            : null;

      let isSelfBlocked = false;
      let canApprove = false;
      let canReject = false;

      if (isPending && isManagedRow) {
        if (r.status === 'pending_l1') {
          const soleOwnerFinalShortcut = isSelf && role === 'owner' && soleOwner;
          isSelfBlocked = isSelf && !soleOwnerFinalShortcut;
          canApprove = !isSelfBlocked;
          canReject = !isSelfBlocked;
          if (soleOwnerFinalShortcut) {
            approvalStage = 'final';
          }
        } else if (r.status === 'pending_final' && isAdmin) {
          isSelfBlocked = isSelf && !(role === 'owner' && soleOwner);
          canApprove = !isSelfBlocked;
          canReject = !isSelfBlocked;
        }
      }

      let coverageBeforePct: number | null = null;
      let coverageAfterPct: number | null = null;
      let teammateOverlaps: HrAbsenceOverlap[] = [];

      if (isPending && isManagedRow) {
        const overlappingApproved = effectiveApprovedAbsences.filter(
          (a) =>
            a.legalEntityId === r.legal_entity_id &&
            a.departmentId === r.department_id &&
            a.employeeId !== r.employee_id &&
            a.startOn <= rEnd &&
            a.endOn >= rStart,
        );
        teammateOverlaps = overlappingApproved.map((a) => ({
          requestId: a.requestId,
          source: a.source,
          employeeId: a.employeeId,
          employeeName: a.employeeName,
          startOn: a.startOn,
          endOn: a.endOn,
        }));
        const entryHeadcount =
          r.department_id !== null
            ? branchEmployeeIds !== null
              ? (branchHeadcountByDept.get(r.department_id) ?? 0)
              : (deptHeadcountById.get(r.department_id) ?? 0)
            : totalActiveHeadcount;
        const peakOthers = peakConcurrentEmployeesInRange(
          overlappingApproved,
          rStart,
          rEnd,
        );
        coverageBeforePct = coveragePctFor(entryHeadcount, peakOthers);
        coverageAfterPct =
          entryHeadcount > 0 ? coveragePctFor(entryHeadcount, peakOthers + 1) : 100;
      }

      entries.push({
        id: r.id,
        source: 'leave',
        legalEntityId: r.legal_entity_id,
        employeeId: r.employee_id,
        employeeName: r.employee_name ?? '',
        departmentId: r.department_id,
        departmentName: r.department_name,
        workLocationId: isAdmin ? (employeeWorkLocationById.get(r.employee_id) ?? null) : null,
        startOn: rStart,
        endOn: rEnd,
        days: formatDecimalTrim(money(r.days)),
        status: r.status,
        isSelf,
        kind: r.kind,
        reason: r.reason,
        canAct: canApprove || canReject,
        canApprove,
        canReject,
        canCancel: isSelf && isPending,
        approvalStage,
        isSelfBlocked,
        coverageBeforePct,
        coverageAfterPct,
        teammateOverlaps,
      });
    }

    // Merge peer-redacted approved absences (trips + teammates' approved leave outside privileged scope).
    for (const a of effectiveApprovedAbsences) {
      if (a.startOn > parsed.endOn || a.endOn < parsed.startOn) continue;
      if (a.source === 'leave' && seenLeaveIds.has(a.requestId)) continue;

      const isSelf = callerEmpId !== null && a.employeeId === callerEmpId;
      entries.push({
        id: a.requestId,
        source: a.source,
        legalEntityId: a.legalEntityId,
        employeeId: a.employeeId,
        employeeName: a.employeeName,
        departmentId: a.departmentId,
        departmentName: a.departmentName,
        workLocationId: isAdmin ? (employeeWorkLocationById.get(a.employeeId) ?? null) : null,
        startOn: a.startOn,
        endOn: a.endOn,
        days: formatDecimalTrim(money(a.days)),
        status: 'approved',
        isSelf,
        kind: null,
        reason: null,
        canAct: false,
        canApprove: false,
        canReject: false,
        canCancel: false,
        approvalStage: null,
        isSelfBlocked: false,
        coverageBeforePct: null,
        coverageAfterPct: null,
        teammateOverlaps: [],
      });
    }

    entries.sort(
      (a, b) =>
        a.startOn.localeCompare(b.startOn) ||
        a.endOn.localeCompare(b.endOn) ||
        a.employeeName.localeCompare(b.employeeName) ||
        a.id.localeCompare(b.id),
    );

    return {
      viewerCapability,
      localizationPack,
      startOn: parsed.startOn,
      endOn: parsed.endOn,
      viewMode: parsed.viewMode,
      today: todayVn,
      holidays,
      whoIsOutToday,
      next14DaysStrip,
      departments,
      workLocations,
      entries,
    };
  },
});

// oxlint-disable-next-line typescript/no-explicit-any -- matches hrQueries registration array signature.
export const hrLeaveCalendarQueries: QueryDef<any, any>[] = [
  selfLeavePreview,
  teamLeaveCalendarRead,
];
