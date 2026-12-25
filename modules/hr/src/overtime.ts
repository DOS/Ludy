// SPDX-License-Identifier: AGPL-3.0-only
// HR 2-level overtime (OT) request workflow with DB/server anti-self-approval and payroll rollup (#4448, Stage 5B, #6513 Stage 11A).
import { sql } from 'kysely';
import { kernelManifest } from '@ludy/kernel';
import {
  auditValue,
  HR_OVERTIME_ANNUAL_NEAR_CAP_PERCENT,
  HR_OVERTIME_COMMENTARY_RULES,
  HR_OVERTIME_DAILY_MAX_HOURS,
  HR_OVERTIME_DEFAULT_ANNUAL_CAP_HOURS,
  HR_OVERTIME_MONTHLY_CAP_HOURS,
  isEffectiveHoliday,
  resolveEffectiveDayKind,
  tableWrite,
  vietnamHolidays,
  vietnamMonth,
  zHrOvertimeDecide,
  zHrOvertimeList,
  zHrOvertimeRef,
  zHrOvertimeSettingsGet,
  zHrOvertimeSettingsSet,
  zHrOvertimeYtdSummaryAsk,
  zHrSelfOvertimeList,
  zHrSelfOvertimePreview,
  zHrSelfOvertimeSubmit,
  type HrOvertimeActionResult,
  type HrOvertimeAnnualCapHours,
  type HrOvertimeDayType,
  type HrOvertimeRequestView,
  type HrOvertimeSettings,
  type HrOvertimeSettingsSet,
  type HrOvertimeStatus,
  type HrOvertimeYtdEmployeeSummary,
  type HrOvertimeYtdSummaryAsk,
  type HrOvertimeYtdSummaryResult,
  type HrSelfOvertimeListResult,
  type HrSelfOvertimePreview,
  type HrSelfOvertimePreviewResult,
  type HrSelfOvertimeSubmitResult,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { lockEmployeeErasure, MANAGERS, resolveEntity, userOf } from './employees.ts';
import { creditOvertimeToCompOff } from './comp-off.ts';
import { loadHolidayOverrides, orgIncludeVietnamHolidays } from './holidays.ts';
import { assertL1Authority, assertNotSelfApprover, resolveSelfEmployee, selfNotLinked, STAFF_ROLES } from './leave-requests.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso } from './payroll-dates.ts';
import { lockOvertimeRun, syncEmployeeDraftPayrollOvertime } from './payroll-run.ts';
import {
  evaluateEmployeeArt107Caps,
  evaluateLaborCodeArt107Caps,
  loadShiftNormalHoursForEmployeeDates,
} from './overtime-caps.ts';

const OVERTIME = hrManifest.tables.ludy_hr.overtime_request;
const HR_OVERTIME_PHYSICAL_MONTH_MAX_HOURS = 744;

export async function lockOvertimeEmployeeMonth(
  trx: QueryContext['trx'],
  orgId: string,
  employeeId: string,
  month: string,
): Promise<void> {
  const key = `hr_ot_emp:${orgId.toLowerCase()}:${employeeId.toLowerCase()}:${month}`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

const otNotFound = () =>
  new DomainError('HR_OVERTIME_NOT_FOUND', 404, 'Không tìm thấy đơn xin làm thêm giờ này');
const invalidOtState = (message: string) =>
  new DomainError('HR_OVERTIME_INVALID_STATE', 409, message);

async function assertUnlockedPayrollRunForCompOff(
  ctx: { trx: QueryContext['trx']; orgId: string },
  legalEntityId: string,
  month: string,
): Promise<void> {
  const lockedRun = await ctx.trx
    .selectFrom('ludy_hr.payroll_run')
    .select(['id'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('month', '=', month)
    .where('status', 'in', ['approved', 'paid', 'closed'])
    .limit(1)
    .executeTakeFirst();
  if (lockedRun) {
    throw invalidOtState('Kỳ lương tháng này đã được duyệt hoặc chi trả, không thể quy đổi OT sang nghỉ bù');
  }
}

export async function readOvertimeSettings(trx: QueryContext['trx'], orgId: string): Promise<HrOvertimeSettings> {
  const row = await trx
    .selectFrom('ludy_kernel.tenant')
    .select(['hr_overtime_require_l1', 'hr_overtime_annual_cap_hours'])
    .where('org_id', '=', orgId)
    .executeTakeFirst();
  const rawCap = row?.hr_overtime_annual_cap_hours;
  const annualCapHours: HrOvertimeAnnualCapHours = rawCap === 300 ? 300 : HR_OVERTIME_DEFAULT_ANNUAL_CAP_HOURS;
  return {
    requireL1: row?.hr_overtime_require_l1 === true,
    annualCapHours,
  };
}

async function readOvertimeRequireL1(trx: QueryContext['trx'], orgId: string): Promise<boolean> {
  return (await readOvertimeSettings(trx, orgId)).requireL1;
}

export function evaluateAnnualOvertimeCap(
  ytdHours: ReturnType<typeof money>,
  annualCapHours: HrOvertimeAnnualCapHours,
): {
  percentOfCap: number;
  nearAnnualCap: boolean;
  exceedsAnnualCap: boolean;
} {
  const capDec = money(annualCapHours);
  const nearThreshold = capDec.times(HR_OVERTIME_ANNUAL_NEAR_CAP_PERCENT).div(100);
  const percentOfCap = Number(ytdHours.times(100).div(capDec).toDecimalPlaces(1).toFixed());
  return {
    percentOfCap,
    nearAnnualCap: ytdHours.greaterThanOrEqualTo(nearThreshold),
    exceedsAnnualCap: ytdHours.greaterThan(capDec),
  };
}

export async function loadEmployeeYtdOvertimeTotals(
  trx: QueryContext['trx'],
  orgId: string,
  employeeId: string,
  year: string,
): Promise<{ approvedHours: ReturnType<typeof money>; activeHours: ReturnType<typeof money> }> {
  const rows = await trx
    .selectFrom('ludy_hr.overtime_request')
    .select(['hours', 'status'])
    .where('org_id', '=', orgId)
    .where('employee_id', '=', employeeId)
    .where('month', '>=', `${year}-01`)
    .where('month', '<=', `${year}-12`)
    .where('status', 'in', ['pending_l1', 'pending_final', 'approved'])
    .execute();
  let approvedHours = money(0);
  let activeHours = money(0);
  for (const r of rows) {
    const h = money(r.hours);
    activeHours = activeHours.plus(h);
    if (r.status === 'approved') {
      approvedHours = approvedHours.plus(h);
    }
  }
  return { approvedHours, activeHours };
}

interface RawOvertimeRow {
  id: string;
  legal_entity_id: string;
  employee_id: string;
  employee_name: string | null;
  department_id: string | null;
  department_name: string | null;
  month: string;
  work_date: Date | string;
  hours: string;
  day_type: HrOvertimeDayType;
  is_night: boolean;
  credit_to_comp_off: boolean;
  status: HrOvertimeStatus;
  l1_approver_user_id: string | null;
  l1_acted_at: Date | string | null;
  final_acted_by: string | null;
  final_acted_at: Date | string | null;
  reason: string | null;
  decision_note: string | null;
  created_at: Date | string;
}

function formatHoursString(raw: ReturnType<typeof money>): string {
  const fixed = raw.toDecimalPlaces(2).toFixed();
  return fixed.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
}

function mapOvertimeView(
  row: RawOvertimeRow,
  totals: {
    monthTotal: ReturnType<typeof money>;
    dayTotal: ReturnType<typeof money>;
    yearTotal: ReturnType<typeof money>;
    normalShiftHoursToday: ReturnType<typeof money>;
    annualCapHours: HrOvertimeAnnualCapHours;
  },
): HrOvertimeRequestView {
  const rule = HR_OVERTIME_COMMENTARY_RULES[row.day_type];
  const erased = row.employee_name === null;
  // Cap warnings describe active requests: a cancelled or rejected row keeps its totals but no warning badge (#4877).
  const terminal = row.status === 'cancelled' || row.status === 'rejected';
  const annual = evaluateAnnualOvertimeCap(totals.yearTotal, totals.annualCapHours);
  const capEval = terminal
    ? null
    : evaluateLaborCodeArt107Caps({
        normalShiftHoursToday: totals.normalShiftHoursToday,
        existingDailyOtHours: totals.dayTotal,
        existingMonthlyOtHours: totals.monthTotal,
        existingAnnualOtHours: totals.yearTotal,
        annualCapHours: totals.annualCapHours,
      });
  return {
    id: row.id,
    employeeId: row.employee_id,
    employeeName: row.employee_name ?? '',
    legalEntityId: row.legal_entity_id,
    departmentId: row.department_id,
    departmentName: row.department_name,
    month: row.month,
    workDate: iso(row.work_date),
    hours: formatHoursString(money(row.hours)),
    dayType: row.day_type,
    isNight: row.is_night,
    creditToCompOff: row.credit_to_comp_off,
    multiplierPercent: rule.multiplierPercent,
    ruleStatus: rule.status,
    ruleId: rule.ruleId,
    status: row.status,
    l1ApproverUserId: row.l1_approver_user_id,
    l1ActedAt: row.l1_acted_at === null ? null : new Date(row.l1_acted_at).toISOString(),
    finalActedBy: row.final_acted_by,
    finalActedAt: row.final_acted_at === null ? null : new Date(row.final_acted_at).toISOString(),
    reason: erased ? null : row.reason,
    decisionNote: erased ? null : row.decision_note,
    monthHoursTotal: formatHoursString(totals.monthTotal),
    exceedsMonthlyCap: !terminal && totals.monthTotal.greaterThan(money(HR_OVERTIME_MONTHLY_CAP_HOURS)),
    dayHoursTotal: formatHoursString(totals.dayTotal),
    exceedsDailyCap: !terminal && totals.dayTotal.greaterThan(money(HR_OVERTIME_DAILY_MAX_HOURS)),
    yearHoursTotal: formatHoursString(totals.yearTotal),
    annualCapHours: totals.annualCapHours,
    nearAnnualCap: !terminal && annual.nearAnnualCap,
    exceedsAnnualCap: !terminal && annual.exceedsAnnualCap,
    otCapWarnings: capEval ? capEval.warnings : [],
    createdAt: new Date(row.created_at).toISOString(),
  };
}

async function queryOvertimeViews(
  trx: QueryContext['trx'],
  orgId: string,
  filters: {
    employeeId?: string;
    departmentId?: string;
    departmentIds?: readonly string[];
    legalEntityId?: string;
    month?: string;
    status?: HrOvertimeStatus;
    limit: number;
  },
): Promise<HrOvertimeRequestView[]> {
  let q = trx
    .selectFrom('ludy_hr.overtime_request as ot')
    .leftJoin('ludy_hr.department as d', (j) =>
      j.onRef('d.org_id', '=', 'ot.org_id').onRef('d.id', '=', 'ot.department_id'),
    )
    .select([
      'ot.id',
      'ot.legal_entity_id',
      'ot.employee_id',
      sql<string | null>`ludy_hr.overtime_request_employee_name(ot.org_id, ot.id)`.as('employee_name'),
      'ot.department_id',
      'd.name as department_name',
      'ot.month',
      'ot.work_date',
      'ot.hours',
      'ot.day_type',
      'ot.is_night',
      'ot.credit_to_comp_off',
      'ot.status',
      'ot.l1_approver_user_id',
      'ot.l1_acted_at',
      'ot.final_acted_by',
      'ot.final_acted_at',
      'ot.reason',
      'ot.decision_note',
      'ot.created_at',
    ])
    .where('ot.org_id', '=', orgId)
    .orderBy('ot.work_date', 'desc')
    .orderBy('ot.created_at', 'desc')
    .orderBy('ot.id', 'desc')
    .limit(filters.limit);

  if (filters.employeeId !== undefined) q = q.where('ot.employee_id', '=', filters.employeeId);
  if (filters.departmentId !== undefined) q = q.where('ot.department_id', '=', filters.departmentId);
  if (filters.departmentIds !== undefined && filters.departmentIds.length > 0) {
    q = q.where('ot.department_id', 'in', [...filters.departmentIds]);
  }
  if (filters.legalEntityId !== undefined) q = q.where('ot.legal_entity_id', '=', filters.legalEntityId);
  if (filters.month !== undefined) q = q.where('ot.month', '=', filters.month);
  if (filters.status !== undefined) q = q.where('ot.status', '=', filters.status);

  const rows = (await q.execute()) as RawOvertimeRow[];
  if (rows.length === 0) return [];

  const employeeIds = [...new Set(rows.map((r) => r.employee_id))];
  const workDates = [...new Set(rows.map((r) => iso(r.work_date)))];
  const years = [...new Set(rows.map((r) => r.month.slice(0, 4)))].sort();
  const minMonth = `${years[0]!}-01`;
  const maxMonth = `${years[years.length - 1]!}-12`;

  const [settings, activeRows, shiftHoursMap] = await Promise.all([
    readOvertimeSettings(trx, orgId),
    trx
      .selectFrom('ludy_hr.overtime_request')
      .select(['employee_id', 'month', 'work_date', 'hours'])
      .where('org_id', '=', orgId)
      .where('employee_id', 'in', employeeIds)
      .where('month', '>=', minMonth)
      .where('month', '<=', maxMonth)
      .where('status', 'in', ['pending_l1', 'pending_final', 'approved'])
      .execute(),
    loadShiftNormalHoursForEmployeeDates(trx, orgId, employeeIds, workDates),
  ]);

  const monthTotals = new Map<string, ReturnType<typeof money>>();
  const dayTotals = new Map<string, ReturnType<typeof money>>();
  const yearTotals = new Map<string, ReturnType<typeof money>>();
  for (const active of activeRows) {
    const h = money(active.hours);
    const mKey = `${active.employee_id}:${active.month}`;
    monthTotals.set(mKey, (monthTotals.get(mKey) ?? money(0)).plus(h));
    const dKey = `${active.employee_id}:${iso(active.work_date)}`;
    dayTotals.set(dKey, (dayTotals.get(dKey) ?? money(0)).plus(h));
    const yKey = `${active.employee_id}:${active.month.slice(0, 4)}`;
    yearTotals.set(yKey, (yearTotals.get(yKey) ?? money(0)).plus(h));
  }

  return rows.map((row) => {
    const rowWorkDate = iso(row.work_date);
    return mapOvertimeView(row, {
      monthTotal: monthTotals.get(`${row.employee_id}:${row.month}`) ?? money(0),
      dayTotal: dayTotals.get(`${row.employee_id}:${rowWorkDate}`) ?? money(0),
      yearTotal: yearTotals.get(`${row.employee_id}:${row.month.slice(0, 4)}`) ?? money(0),
      normalShiftHoursToday: shiftHoursMap.get(`${row.employee_id}:${rowWorkDate}`) ?? money(0),
      annualCapHours: settings.annualCapHours,
    });
  });
}

async function assertEmployeeNotErasedForRequest(
  trx: QueryContext['trx'],
  orgId: string,
  requestId: string,
): Promise<void> {
  const { rows } = await sql<{ name: string | null }>`
    SELECT ludy_hr.overtime_request_employee_name(${orgId}::uuid, ${requestId}::uuid) AS name
  `.execute(trx);
  if (!rows[0]?.name) {
    throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã được xóa theo yêu cầu');
  }
}

async function preReadAndLockOvertimeErasure(
  trx: QueryContext['trx'],
  orgId: string,
  requestId: string,
): Promise<{ id: string; employee_id: string }> {
  const preRead = await trx
    .selectFrom('ludy_hr.overtime_request')
    .select(['id', 'employee_id'])
    .where('org_id', '=', orgId)
    .where('id', '=', requestId)
    .executeTakeFirst();
  if (!preRead) throw otNotFound();
  await lockEmployeeErasure(trx, orgId, preRead.employee_id);
  return preRead;
}

export const selfOvertimeSubmit = defineCommand({
  name: 'hr.self.overtime.submit',
  input: zHrSelfOvertimeSubmit,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'overtime_request', [
      'org_id',
      'legal_entity_id',
      'employee_id',
      'department_id',
      'month',
      'work_date',
      'hours',
      'day_type',
      'is_night',
      'credit_to_comp_off',
      'status',
      'reason',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrSelfOvertimeSubmitResult> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    const month = input.workDate.slice(0, 7);
    await lockOvertimeEmployeeMonth(ctx.trx, ctx.orgId, emp.id, month);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, emp.id);
    const lockedEmp = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'status', 'erased_at', 'department_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', emp.id)
      .executeTakeFirst();
    if (!lockedEmp || lockedEmp.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã được xóa theo yêu cầu');
    }
    if (lockedEmp.status !== 'active') {
      throw new DomainError('HR_EMPLOYEE_ENDED', 409, 'Nhân viên đã nghỉ việc, không thể gửi đơn làm thêm giờ');
    }

    const existingRows = await ctx.trx
      .selectFrom('ludy_hr.overtime_request')
      .select(['work_date', 'hours'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .where('month', '=', month)
      .where('status', 'in', ['pending_l1', 'pending_final', 'approved'])
      .execute();

    let totalHours = money(input.hours);
    let dayTotalHours = money(input.hours);
    for (const row of existingRows) {
      const h = money(row.hours);
      totalHours = totalHours.plus(h);
      if (iso(row.work_date) === input.workDate) {
        dayTotalHours = dayTotalHours.plus(h);
      }
    }
    if (totalHours.greaterThan(HR_OVERTIME_PHYSICAL_MONTH_MAX_HOURS)) {
      throw new DomainError('VALIDATION', 422, 'Tổng số giờ làm thêm trong tháng không được vượt quá 744 giờ');
    }

    let initialStatus: 'pending_l1' | 'pending_final' = 'pending_final';
    if (lockedEmp.department_id !== null) {
      const dept = await ctx.trx
        .selectFrom('ludy_hr.department')
        .select(['manager_user_id', 'archived_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', lockedEmp.department_id)
        .executeTakeFirst();
      if (
        dept &&
        dept.archived_at === null &&
        dept.manager_user_id !== null &&
        dept.manager_user_id !== callerUserId
      ) {
        const managerMember = await ctx.trx
          .selectFrom('ludy_kernel.tenant_member')
          .select('role')
          .where('org_id', '=', ctx.orgId)
          .where('user_id', '=', dept.manager_user_id)
          .executeTakeFirst();
        if (managerMember && managerMember.role !== 'viewer') {
          initialStatus = 'pending_l1';
        }
      }
    }

    const creditToCompOff = input.creditToCompOff === true;
    if (creditToCompOff && input.dayType !== 'weekend' && input.dayType !== 'holiday') {
      throw new DomainError(
        'HR_COMP_OFF_WEEKEND_HOLIDAY_ONLY',
        422,
        'Chỉ làm thêm vào ngày nghỉ hàng tuần hoặc ngày lễ mới quy đổi sang nghỉ bù được',
      );
    }

    const inserted = await ctx.trx
      .insertInto('ludy_hr.overtime_request')
      .values({
        org_id: ctx.orgId,
        employee_id: emp.id,
        department_id: lockedEmp.department_id,
        month,
        work_date: input.workDate,
        hours: formatHoursString(money(input.hours)),
        day_type: input.dayType,
        is_night: input.isNight,
        credit_to_comp_off: creditToCompOff,
        status: initialStatus,
        reason: input.reason ?? null,
        created_by: callerUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'legal_entity_id'])
      .executeTakeFirstOrThrow();

    const monthHoursTotal = formatHoursString(totalHours);
    const exceedsMonthlyCap = totalHours.greaterThan(money(HR_OVERTIME_MONTHLY_CAP_HOURS));
    const dayHoursTotal = formatHoursString(dayTotalHours);
    const exceedsDailyCap = dayTotalHours.greaterThan(money(HR_OVERTIME_DAILY_MAX_HOURS));
    const year = month.slice(0, 4);
    const [settings, ytdTotals, shiftHoursMap] = await Promise.all([
      readOvertimeSettings(ctx.trx, ctx.orgId),
      loadEmployeeYtdOvertimeTotals(ctx.trx, ctx.orgId, emp.id, year),
      loadShiftNormalHoursForEmployeeDates(ctx.trx, ctx.orgId, [emp.id], [input.workDate]),
    ]);
    const annualEval = evaluateAnnualOvertimeCap(ytdTotals.activeHours, settings.annualCapHours);
    const capEval = evaluateLaborCodeArt107Caps({
      normalShiftHoursToday: shiftHoursMap.get(`${emp.id}:${input.workDate}`) ?? money(0),
      existingDailyOtHours: dayTotalHours,
      existingMonthlyOtHours: totalHours,
      existingAnnualOtHours: ytdTotals.activeHours,
      annualCapHours: settings.annualCapHours,
    });

    await ctx.emit('hr.approval.waiting', {
      requestKind: 'overtime',
      requestId: inserted.id,
      legalEntityId: inserted.legal_entity_id,
    });

    ctx.audit({
      requestId: inserted.id,
      employeeId: emp.id,
      legalEntityId: inserted.legal_entity_id,
      month,
      hours: formatHoursString(money(input.hours)),
      dayType: input.dayType,
      isNight: input.isNight,
      creditToCompOff,
      status: initialStatus,
      exceedsMonthlyCap,
      exceedsDailyCap,
      nearAnnualCap: annualEval.nearAnnualCap,
      exceedsAnnualCap: annualEval.exceedsAnnualCap,
      ...(input.reason !== undefined ? { reason: auditValue(OVERTIME, 'reason', input.reason) } : {}),
    });

    return {
      requestId: inserted.id,
      status: initialStatus,
      month,
      monthHoursTotal,
      exceedsMonthlyCap,
      dayHoursTotal,
      exceedsDailyCap,
      year,
      yearHoursTotal: formatHoursString(ytdTotals.activeHours),
      annualCapHours: settings.annualCapHours,
      nearAnnualCap: annualEval.nearAnnualCap,
      exceedsAnnualCap: annualEval.exceedsAnnualCap,
      otCapWarnings: capEval.warnings,
    };
  },
});

export const selfOvertimeCancel = defineCommand({
  name: 'hr.self.overtime.cancel',
  input: zHrOvertimeRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: { requestId: string }) => ({ type: 'hr.overtime_request', id: input.requestId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'overtime_request', ['status', 'updated_at'])],
  handler: async (ctx, input): Promise<HrOvertimeActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    const existing = await ctx.trx
      .selectFrom('ludy_hr.overtime_request')
      .select(['id', 'employee_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw otNotFound();
    if (existing.employee_id !== emp.id) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ nhân viên gửi đơn mới có thể hủy đơn làm thêm giờ này');
    }
    if (existing.status !== 'pending_l1' && existing.status !== 'pending_final') {
      throw invalidOtState('Chỉ hủy được đơn làm thêm giờ đang chờ duyệt');
    }

    await ctx.trx
      .updateTable('ludy_hr.overtime_request')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({ requestId: existing.id, employeeId: existing.employee_id });
    return { requestId: existing.id, status: 'cancelled', payrollRunUpdated: false };
  },
});

export const selfOvertimeList = defineQuery({
  name: 'hr.self.overtime.list',
  input: zHrSelfOvertimeList,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<HrSelfOvertimeListResult> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    const managedRows = await ctx.trx
      .selectFrom('ludy_hr.department')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('manager_user_id', '=', callerUserId)
      .where('archived_at', 'is', null)
      .execute();
    const managedDeptIds = managedRows.map((d) => d.id);

    const requests = emp
      ? await queryOvertimeViews(ctx.trx, ctx.orgId, {
          employeeId: emp.id,
          ...(input.month !== undefined ? { month: input.month } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          limit: input.limit,
        })
      : [];

    const teamPending =
      managedDeptIds.length > 0
        ? (
            await queryOvertimeViews(ctx.trx, ctx.orgId, {
              departmentIds: managedDeptIds,
              status: 'pending_l1',
              ...(input.month !== undefined ? { month: input.month } : {}),
              limit: input.limit,
            })
          ).filter((r) => !emp || r.employeeId !== emp.id)
        : [];

    let approvedSum = money(0);
    for (const r of requests) {
      if (r.status === 'approved' && (input.month === undefined || r.month === input.month)) {
        approvedSum = approvedSum.plus(money(r.hours));
      }
    }

    const settings = await readOvertimeSettings(ctx.trx, ctx.orgId);
    const targetYear = (input.month ?? vietnamMonth(new Date())).slice(0, 4);
    const ytdTotals = emp
      ? await loadEmployeeYtdOvertimeTotals(ctx.trx, ctx.orgId, emp.id, targetYear)
      : { approvedHours: money(0), activeHours: money(0) };
    const annualEval = evaluateAnnualOvertimeCap(ytdTotals.activeHours, settings.annualCapHours);

    return {
      requests,
      teamPending,
      monthApprovedHours: formatHoursString(approvedSum),
      yearApprovedHours: formatHoursString(ytdTotals.approvedHours),
      yearActiveHours: formatHoursString(ytdTotals.activeHours),
      annualCapHours: settings.annualCapHours,
      nearAnnualCap: annualEval.nearAnnualCap,
      exceedsAnnualCap: annualEval.exceedsAnnualCap,
    };
  },
});

export const overtimeList = defineQuery({
  name: 'hr.overtime.list',
  input: zHrOvertimeList,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrOvertimeRequestView[]> => {
    userOf(ctx.actor);
    return queryOvertimeViews(ctx.trx, ctx.orgId, {
      ...(input.employeeId !== undefined ? { employeeId: input.employeeId } : {}),
      ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
      ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
      ...(input.month !== undefined ? { month: input.month } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      limit: input.limit,
    });
  },
});

async function updatePendingL1WithGuard(
  trx: QueryContext['trx'],
  orgId: string,
  requestId: string,
  departmentId: string | null,
  callerUserId: string,
  requireDepartmentManager: boolean,
  next: { status: 'pending_final' | 'rejected'; note: string | undefined; now: Date },
): Promise<void> {
  let updateQ = trx
    .updateTable('ludy_hr.overtime_request')
    .set({
      status: next.status,
      l1_approver_user_id: callerUserId,
      l1_acted_at: next.now,
      ...(next.note !== undefined ? { decision_note: next.note } : {}),
      updated_at: next.now,
    })
    .where('org_id', '=', orgId)
    .where('id', '=', requestId)
    .where('status', '=', 'pending_l1');
  if (requireDepartmentManager) {
    if (departmentId === null) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ quản lý phòng ban được phân công hoặc quản trị viên mới duyệt được đơn này');
    }
    updateQ = updateQ.where(
      sql<boolean>`ludy_hr.lock_active_department_l1_actor(${orgId}::uuid, ${departmentId}::uuid)`,
    );
  }
  const updated = await updateQ.executeTakeFirst();
  if (!updated || updated.numUpdatedRows === 0n) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ quản lý phòng ban được phân công hoặc quản trị viên mới duyệt được đơn này');
  }
}

export const overtimeApproveL1 = defineCommand({
  name: 'hr.overtime.approve_l1',
  input: zHrOvertimeDecide,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: { requestId: string }) => ({ type: 'hr.overtime_request', id: input.requestId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'overtime_request', [
      'status',
      'l1_approver_user_id',
      'l1_acted_at',
      'decision_note',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrOvertimeActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = ctx.role;
    if (!role) throw new DomainError('FORBIDDEN', 403, 'Chưa xác định vai trò trong tổ chức');

    await preReadAndLockOvertimeErasure(ctx.trx, ctx.orgId, input.requestId);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.overtime_request')
      .select(['id', 'employee_id', 'department_id', 'work_date', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw otNotFound();

    await assertEmployeeNotErasedForRequest(ctx.trx, ctx.orgId, existing.id);
    const authority = await assertL1Authority(ctx.trx, ctx.orgId, callerUserId, existing, ctx.now);
    if (existing.status !== 'pending_l1') {
      throw invalidOtState('Chỉ duyệt cấp 1 được đơn đang ở trạng thái chờ cấp 1');
    }

    await updatePendingL1WithGuard(
      ctx.trx,
      ctx.orgId,
      existing.id,
      existing.department_id,
      callerUserId,
      authority === 'member',
      { status: 'pending_final', note: input.note, now: ctx.now },
    );

    const capEval = await evaluateEmployeeArt107Caps(ctx.trx, ctx.orgId, {
      employeeId: existing.employee_id,
      workDate: iso(existing.work_date),
    });

    const noted = input.note !== undefined;
    ctx.audit({
      requestId: existing.id,
      employeeId: existing.employee_id,
      authority,
      noted,
    });

    return {
      requestId: existing.id,
      status: 'pending_final',
      payrollRunUpdated: false,
      ...(capEval.warnings.length > 0 ? { otCapWarnings: capEval.warnings } : {}),
    };
  },
});

export const overtimeApproveFinal = defineCommand({
  name: 'hr.overtime.approve_final',
  input: zHrOvertimeDecide,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { requestId: string }) => ({ type: 'hr.overtime_request', id: input.requestId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'overtime_request', [
      'status',
      'credit_to_comp_off',
      'final_acted_by',
      'final_acted_at',
      'decision_note',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'comp_off_entry', [
      'org_id',
      'legal_entity_id',
      'employee_id',
      'hours_delta',
      'source_kind',
      'overtime_request_id',
      'work_date',
      'status',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_line', [
      'employment_id',
      'inputs',
      'status',
      'gross',
      'employee_insurance',
      'employer_insurance',
      'union_fee',
      'taxable_income',
      'pit',
      'net',
      'employer_cost',
      'breakdown',
      'checks',
      'rules_used',
      'refusal',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_run', ['updated_at']),
  ],
  handler: async (ctx, input): Promise<HrOvertimeActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = ctx.role;
    if (!role) throw new DomainError('FORBIDDEN', 403, 'Chưa xác định vai trò trong tổ chức');

    const preRead = await ctx.trx
      .selectFrom('ludy_hr.overtime_request')
      .select(['id', 'legal_entity_id', 'employee_id', 'month', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .executeTakeFirst();
    if (!preRead) throw otNotFound();

    await lockOvertimeRun(ctx.trx, ctx.orgId, preRead.legal_entity_id, preRead.month);
    await lockOvertimeEmployeeMonth(ctx.trx, ctx.orgId, preRead.employee_id, preRead.month);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);

    await assertEmployeeNotErasedForRequest(ctx.trx, ctx.orgId, preRead.id);
    const selfApproved = await assertNotSelfApprover(ctx.trx, ctx.orgId, callerUserId, role, preRead.employee_id, true);
    if (preRead.status !== 'pending_l1' && preRead.status !== 'pending_final') {
      throw invalidOtState('Chỉ duyệt chốt được đơn làm thêm giờ đang chờ duyệt');
    }

    const existing = await ctx.trx
      .selectFrom('ludy_hr.overtime_request')
      .select(['id', 'legal_entity_id', 'employee_id', 'month', 'work_date', 'hours', 'day_type', 'is_night', 'credit_to_comp_off', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw otNotFound();
    if (existing.status !== 'pending_l1' && existing.status !== 'pending_final') {
      throw invalidOtState('Chỉ duyệt chốt được đơn làm thêm giờ đang chờ duyệt');
    }
    if (existing.status === 'pending_l1' && (await readOvertimeRequireL1(ctx.trx, ctx.orgId))) {
      throw new DomainError(
        'HR_OVERTIME_L1_REQUIRED',
        409,
        'Tổ chức đang bật chế độ bắt buộc duyệt cấp 1 trước khi duyệt chốt',
      );
    }

    const activeMonthRows = await ctx.trx
      .selectFrom('ludy_hr.overtime_request')
      .select(['id', 'work_date', 'hours', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', existing.employee_id)
      .where('month', '=', existing.month)
      .where('status', 'in', ['pending_l1', 'pending_final', 'approved'])
      .execute();
    const targetDate = iso(existing.work_date);
    let approvedTotal = money(existing.hours);
    let monthTotal = money(existing.hours);
    let dayTotal = money(existing.hours);
    for (const row of activeMonthRows) {
      if (row.id === existing.id) continue;
      const h = money(row.hours);
      monthTotal = monthTotal.plus(h);
      if (iso(row.work_date) === targetDate) {
        dayTotal = dayTotal.plus(h);
      }
      if (row.status === 'approved') {
        approvedTotal = approvedTotal.plus(h);
      }
    }
    if (approvedTotal.greaterThan(HR_OVERTIME_PHYSICAL_MONTH_MAX_HOURS)) {
      throw new DomainError('VALIDATION', 422, 'Tổng số giờ làm thêm đã duyệt trong tháng không được vượt quá 744 giờ');
    }

    const nextCreditToCompOff =
      input.creditToCompOff !== undefined ? input.creditToCompOff : existing.credit_to_comp_off;
    if (nextCreditToCompOff && existing.day_type !== 'weekend' && existing.day_type !== 'holiday') {
      throw new DomainError(
        'HR_COMP_OFF_WEEKEND_HOLIDAY_ONLY',
        422,
        'Chỉ làm thêm vào ngày nghỉ hàng tuần hoặc ngày lễ mới quy đổi sang nghỉ bù được',
      );
    }
    if (nextCreditToCompOff) {
      await assertUnlockedPayrollRunForCompOff(ctx, existing.legal_entity_id, existing.month);
    }

    await ctx.trx
      .updateTable('ludy_hr.overtime_request')
      .set({
        status: 'approved',
        credit_to_comp_off: nextCreditToCompOff,
        final_acted_by: callerUserId,
        final_acted_at: ctx.now,
        ...(input.note !== undefined ? { decision_note: input.note } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    if (nextCreditToCompOff && (existing.day_type === 'weekend' || existing.day_type === 'holiday')) {
      await creditOvertimeToCompOff(ctx, {
        overtimeRequestId: existing.id,
        legalEntityId: existing.legal_entity_id,
        employeeId: existing.employee_id,
        hours: formatHoursString(money(existing.hours)),
        dayType: existing.day_type,
        workDate: existing.work_date,
        actorUserId: callerUserId,
      });
    }

    const payrollRunUpdated = await syncEmployeeDraftPayrollOvertime(
      ctx,
      existing.legal_entity_id,
      existing.month,
      existing.employee_id,
      nextCreditToCompOff && (existing.day_type === 'weekend' || existing.day_type === 'holiday')
        ? {
            dayType: existing.day_type,
            isNight: existing.is_night,
            hours: formatHoursString(money(existing.hours)),
          }
        : undefined,
    );

    const monthHoursTotal = formatHoursString(monthTotal);
    const exceedsMonthlyCap = monthTotal.greaterThan(money(HR_OVERTIME_MONTHLY_CAP_HOURS));
    const dayHoursTotal = formatHoursString(dayTotal);
    const exceedsDailyCap = dayTotal.greaterThan(money(HR_OVERTIME_DAILY_MAX_HOURS));
    const year = existing.month.slice(0, 4);
    const [settings, ytdTotals, shiftHoursMap] = await Promise.all([
      readOvertimeSettings(ctx.trx, ctx.orgId),
      loadEmployeeYtdOvertimeTotals(ctx.trx, ctx.orgId, existing.employee_id, year),
      loadShiftNormalHoursForEmployeeDates(ctx.trx, ctx.orgId, [existing.employee_id], [targetDate]),
    ]);
    const annualEval = evaluateAnnualOvertimeCap(ytdTotals.activeHours, settings.annualCapHours);
    const capEval = evaluateLaborCodeArt107Caps({
      normalShiftHoursToday: shiftHoursMap.get(`${existing.employee_id}:${targetDate}`) ?? money(0),
      existingDailyOtHours: dayTotal,
      existingMonthlyOtHours: monthTotal,
      existingAnnualOtHours: ytdTotals.activeHours,
      annualCapHours: settings.annualCapHours,
    });
    const noted = input.note !== undefined;
    ctx.audit({
      requestId: existing.id,
      employeeId: existing.employee_id,
      month: existing.month,
      hours: formatHoursString(money(existing.hours)),
      dayType: existing.day_type,
      isNight: existing.is_night,
      creditToCompOff: nextCreditToCompOff,
      exceedsMonthlyCap,
      exceedsDailyCap,
      nearAnnualCap: annualEval.nearAnnualCap,
      exceedsAnnualCap: annualEval.exceedsAnnualCap,
      selfApproved,
      payrollRunUpdated,
      noted,
    });

    return {
      requestId: existing.id,
      status: 'approved',
      payrollRunUpdated,
      creditToCompOff: nextCreditToCompOff,
      monthHoursTotal,
      exceedsMonthlyCap,
      dayHoursTotal,
      exceedsDailyCap,
      yearHoursTotal: formatHoursString(ytdTotals.activeHours),
      annualCapHours: settings.annualCapHours,
      nearAnnualCap: annualEval.nearAnnualCap,
      exceedsAnnualCap: annualEval.exceedsAnnualCap,
      otCapWarnings: capEval.warnings,
    };
  },
});

export const overtimeReject = defineCommand({
  name: 'hr.overtime.reject',
  input: zHrOvertimeDecide,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: { requestId: string }) => ({ type: 'hr.overtime_request', id: input.requestId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'overtime_request', [
      'status',
      'l1_approver_user_id',
      'l1_acted_at',
      'final_acted_by',
      'final_acted_at',
      'decision_note',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrOvertimeActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = ctx.role;
    if (!role) throw new DomainError('FORBIDDEN', 403, 'Chưa xác định vai trò trong tổ chức');

    await preReadAndLockOvertimeErasure(ctx.trx, ctx.orgId, input.requestId);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.overtime_request')
      .select(['id', 'employee_id', 'department_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw otNotFound();

    await assertEmployeeNotErasedForRequest(ctx.trx, ctx.orgId, existing.id);
    if (existing.status !== 'pending_l1' && existing.status !== 'pending_final') {
      throw invalidOtState('Chỉ từ chối được đơn làm thêm giờ đang chờ duyệt');
    }

    let authority: 'l1' | 'owner' | 'admin';
    let selfApproved = false;
    if (existing.status === 'pending_l1') {
      if (role === 'owner' || role === 'admin') {
        selfApproved = await assertNotSelfApprover(ctx.trx, ctx.orgId, callerUserId, role, existing.employee_id, true);
        authority = role;
      } else {
        await assertL1Authority(ctx.trx, ctx.orgId, callerUserId, existing, ctx.now);
        authority = 'l1';
      }
    } else {
      if (role !== 'owner' && role !== 'admin') {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới từ chối được đơn chờ duyệt chính thức');
      }
      selfApproved = await assertNotSelfApprover(ctx.trx, ctx.orgId, callerUserId, role, existing.employee_id, true);
      authority = role;
    }

    if (authority === 'l1') {
      await updatePendingL1WithGuard(
        ctx.trx,
        ctx.orgId,
        existing.id,
        existing.department_id,
        callerUserId,
        true,
        { status: 'rejected', note: input.note, now: ctx.now },
      );
    } else {
      await ctx.trx
        .updateTable('ludy_hr.overtime_request')
        .set({
          status: 'rejected' as const,
          final_acted_by: callerUserId,
          final_acted_at: ctx.now,
          ...(input.note !== undefined ? { decision_note: input.note } : {}),
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    }

    const noted = input.note !== undefined;
    ctx.audit({
      requestId: existing.id,
      employeeId: existing.employee_id,
      authority,
      selfApproved,
      noted,
    });

    return { requestId: existing.id, status: 'rejected', payrollRunUpdated: false };
  },
});

export const overtimeCreditCompOff = defineCommand({
  name: 'hr.overtime.credit_comp_off',
  input: zHrOvertimeRef,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { requestId: string }) => ({ type: 'hr.overtime_request', id: input.requestId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'overtime_request', ['credit_to_comp_off', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'comp_off_entry', [
      'org_id',
      'legal_entity_id',
      'employee_id',
      'hours_delta',
      'source_kind',
      'overtime_request_id',
      'work_date',
      'status',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_line', [
      'employment_id',
      'inputs',
      'status',
      'gross',
      'employee_insurance',
      'employer_insurance',
      'union_fee',
      'taxable_income',
      'pit',
      'net',
      'employer_cost',
      'breakdown',
      'checks',
      'rules_used',
      'refusal',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_run', ['updated_at']),
  ],
  handler: async (ctx, input): Promise<HrOvertimeActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = ctx.role;
    if (!role) throw new DomainError('FORBIDDEN', 403, 'Chưa xác định vai trò trong tổ chức');

    const preRead = await ctx.trx
      .selectFrom('ludy_hr.overtime_request')
      .select(['id', 'legal_entity_id', 'employee_id', 'month', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .executeTakeFirst();
    if (!preRead) throw otNotFound();

    await lockOvertimeRun(ctx.trx, ctx.orgId, preRead.legal_entity_id, preRead.month);
    await lockOvertimeEmployeeMonth(ctx.trx, ctx.orgId, preRead.employee_id, preRead.month);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);
    await assertEmployeeNotErasedForRequest(ctx.trx, ctx.orgId, preRead.id);
    await assertNotSelfApprover(ctx.trx, ctx.orgId, callerUserId, role, preRead.employee_id, true);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.overtime_request')
      .select(['id', 'legal_entity_id', 'employee_id', 'month', 'work_date', 'hours', 'day_type', 'is_night', 'credit_to_comp_off', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw otNotFound();
    if (existing.status !== 'approved') {
      throw invalidOtState('Chỉ quy đổi sang nghỉ bù được đơn làm thêm giờ đã duyệt');
    }
    if (existing.credit_to_comp_off) {
      throw invalidOtState('Đơn làm thêm giờ này đã được quy đổi sang quỹ nghỉ bù');
    }
    await assertUnlockedPayrollRunForCompOff(ctx, existing.legal_entity_id, existing.month);
    if (existing.day_type !== 'weekend' && existing.day_type !== 'holiday') {
      throw new DomainError(
        'HR_COMP_OFF_WEEKEND_HOLIDAY_ONLY',
        422,
        'Chỉ làm thêm vào ngày nghỉ hàng tuần hoặc ngày lễ mới quy đổi sang nghỉ bù được',
      );
    }

    await ctx.trx
      .updateTable('ludy_hr.overtime_request')
      .set({ credit_to_comp_off: true, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    await creditOvertimeToCompOff(ctx, {
      overtimeRequestId: existing.id,
      legalEntityId: existing.legal_entity_id,
      employeeId: existing.employee_id,
      hours: formatHoursString(money(existing.hours)),
      dayType: existing.day_type,
      workDate: existing.work_date,
      actorUserId: callerUserId,
    });

    const payrollRunUpdated = await syncEmployeeDraftPayrollOvertime(
      ctx,
      existing.legal_entity_id,
      existing.month,
      existing.employee_id,
      {
        dayType: existing.day_type,
        isNight: existing.is_night,
        hours: formatHoursString(money(existing.hours)),
      },
    );

    ctx.audit({
      requestId: existing.id,
      employeeId: existing.employee_id,
      month: existing.month,
      hours: formatHoursString(money(existing.hours)),
      dayType: existing.day_type,
      creditToCompOff: true,
      payrollRunUpdated,
    });

    return {
      requestId: existing.id,
      status: 'approved',
      payrollRunUpdated,
      creditToCompOff: true,
    };
  },
});

export const selfOvertimePreview = defineQuery({
  name: 'hr.self.overtime.preview',
  input: zHrSelfOvertimePreview,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input: HrSelfOvertimePreview): Promise<HrSelfOvertimePreviewResult> => {
    const parsed = zHrSelfOvertimePreview.parse(input);
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    const year = parsed.workDate.slice(0, 4);
    const month = parsed.workDate.slice(0, 7);
    const reqHours = money(parsed.hours);

    const [settings, overrides, includeVietnamDefaults, monthRows, ytdTotals, shiftHoursMap] = await Promise.all([
      readOvertimeSettings(ctx.trx, ctx.orgId),
      loadHolidayOverrides(ctx.trx, ctx.orgId, emp.legal_entity_id, parsed.workDate, parsed.workDate),
      orgIncludeVietnamHolidays(ctx.trx, ctx.orgId),
      ctx.trx
        .selectFrom('ludy_hr.overtime_request')
        .select(['work_date', 'hours'])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', emp.id)
        .where('month', '=', month)
        .where('status', 'in', ['pending_l1', 'pending_final', 'approved'])
        .execute(),
      loadEmployeeYtdOvertimeTotals(ctx.trx, ctx.orgId, emp.id, year),
      loadShiftNormalHoursForEmployeeDates(ctx.trx, ctx.orgId, [emp.id], [parsed.workDate]),
    ]);

    let monthTotal = reqHours;
    let dayTotal = reqHours;
    for (const r of monthRows) {
      const h = money(r.hours);
      monthTotal = monthTotal.plus(h);
      if (iso(r.work_date) === parsed.workDate) {
        dayTotal = dayTotal.plus(h);
      }
    }

    const dayKind = resolveEffectiveDayKind(parsed.workDate, overrides, includeVietnamDefaults);
    const resolvedDayType: HrOvertimeDayType =
      dayKind === 'holiday' ? 'holiday' : dayKind === 'weekly_rest_day' ? 'weekend' : 'weekday';
    const override = overrides.find((o) => o.overrideDate === parsed.workDate);
    const statutory = includeVietnamDefaults
      ? vietnamHolidays(Number(year)).find((h) => h.date === parsed.workDate)
      : undefined;
    const holidayLabel = override ? override.label : statutory ? statutory.name : null;

    const projectedYtd = ytdTotals.activeHours.plus(reqHours);
    const annualEval = evaluateAnnualOvertimeCap(projectedYtd, settings.annualCapHours);
    const capEval = evaluateLaborCodeArt107Caps({
      normalShiftHoursToday: shiftHoursMap.get(`${emp.id}:${parsed.workDate}`) ?? money(0),
      existingDailyOtHours: dayTotal,
      existingMonthlyOtHours: monthTotal,
      existingAnnualOtHours: projectedYtd,
      annualCapHours: settings.annualCapHours,
    });

    return {
      workDate: parsed.workDate,
      year,
      resolvedDayType,
      isHolidayOverride: isEffectiveHoliday(parsed.workDate, overrides, includeVietnamDefaults) && Boolean(override),
      isCompensatoryWorkday: override?.kind === 'compensatory_workday',
      holidayLabel,
      monthHoursTotal: formatHoursString(monthTotal),
      exceedsMonthlyCap: monthTotal.greaterThan(money(HR_OVERTIME_MONTHLY_CAP_HOURS)),
      dayHoursTotal: formatHoursString(dayTotal),
      exceedsDailyCap: dayTotal.greaterThan(money(HR_OVERTIME_DAILY_MAX_HOURS)),
      ytdApprovedHours: formatHoursString(ytdTotals.approvedHours),
      ytdActiveHours: formatHoursString(ytdTotals.activeHours),
      projectedYtdHours: formatHoursString(projectedYtd),
      annualCapHours: settings.annualCapHours,
      percentOfCap: annualEval.percentOfCap,
      nearAnnualCap: annualEval.nearAnnualCap,
      exceedsAnnualCap: annualEval.exceedsAnnualCap,
      otCapWarnings: capEval.warnings,
    };
  },
});

export const overtimeYtdSummary = defineQuery({
  name: 'hr.overtime.ytd_summary',
  input: zHrOvertimeYtdSummaryAsk,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input: HrOvertimeYtdSummaryAsk): Promise<HrOvertimeYtdSummaryResult> => {
    const parsed = zHrOvertimeYtdSummaryAsk.parse(input);
    userOf(ctx.actor);
    const legalEntityId = await resolveEntity(ctx, parsed.legalEntityId);
    const year = parsed.year ?? vietnamMonth(new Date()).slice(0, 4);
    const settings = await readOvertimeSettings(ctx.trx, ctx.orgId);

    let otQ = ctx.trx
      .selectFrom('ludy_hr.overtime_request as ot')
      .innerJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'ot.org_id').onRef('e.id', '=', 'ot.employee_id'),
      )
      .leftJoin('ludy_hr.department as d', (j) =>
        j.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
      )
      .select([
        'e.id as employee_id',
        'e.display_name as employee_name',
        'e.legal_entity_id',
        'd.name as department_name',
        'ot.hours',
        'ot.status',
      ])
      .where('ot.org_id', '=', ctx.orgId)
      .where('ot.legal_entity_id', '=', legalEntityId)
      .where('ot.month', '>=', `${year}-01`)
      .where('ot.month', '<=', `${year}-12`)
      .where('ot.status', 'in', ['pending_l1', 'pending_final', 'approved'])
      .where('e.erased_at', 'is', null);

    if (parsed.employeeId !== undefined) {
      otQ = otQ.where('ot.employee_id', '=', parsed.employeeId);
    }

    const rows = await otQ.execute();
    const byEmp = new Map<
      string,
      {
        employeeId: string;
        employeeName: string;
        legalEntityId: string;
        departmentName: string | null;
        approved: ReturnType<typeof money>;
        active: ReturnType<typeof money>;
      }
    >();

    for (const r of rows) {
      const h = money(r.hours);
      let entry = byEmp.get(r.employee_id);
      if (!entry) {
        entry = {
          employeeId: r.employee_id,
          employeeName: r.employee_name,
          legalEntityId: r.legal_entity_id,
          departmentName: r.department_name,
          approved: money(0),
          active: money(0),
        };
        byEmp.set(r.employee_id, entry);
      }
      entry.active = entry.active.plus(h);
      if (r.status === 'approved') {
        entry.approved = entry.approved.plus(h);
      }
    }

    let nearCapCount = 0;
    let exceededCount = 0;
    const employees: HrOvertimeYtdEmployeeSummary[] = [...byEmp.values()]
      .map((entry) => {
        const annual = evaluateAnnualOvertimeCap(entry.active, settings.annualCapHours);
        if (annual.exceedsAnnualCap) exceededCount += 1;
        else if (annual.nearAnnualCap) nearCapCount += 1;
        return {
          employeeId: entry.employeeId,
          employeeName: entry.employeeName,
          legalEntityId: entry.legalEntityId,
          departmentName: entry.departmentName,
          ytdApprovedHours: formatHoursString(entry.approved),
          ytdActiveHours: formatHoursString(entry.active),
          percentOfCap: annual.percentOfCap,
          nearAnnualCap: annual.nearAnnualCap,
          exceedsAnnualCap: annual.exceedsAnnualCap,
        };
      })
      .sort(
        (a, b) =>
          money(b.ytdActiveHours).comparedTo(money(a.ytdActiveHours)) ||
          a.employeeName.localeCompare(b.employeeName),
      );

    return {
      year,
      legalEntityId,
      annualCapHours: settings.annualCapHours,
      nearCapThresholdHours: Number(money(settings.annualCapHours).times(HR_OVERTIME_ANNUAL_NEAR_CAP_PERCENT).div(100).toFixed()),
      nearCapCount,
      exceededCount,
      employees,
    };
  },
});

export const overtimeSettingsGet = defineQuery({
  name: 'hr.overtime.settings.get',
  input: zHrOvertimeSettingsGet,
  access: STAFF_ROLES,
  handler: async (ctx): Promise<HrOvertimeSettings> => readOvertimeSettings(ctx.trx, ctx.orgId),
});

export const overtimeSettingsSet = defineCommand({
  name: 'hr.overtime.settings.set',
  input: zHrOvertimeSettingsSet,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'tenant', [
      'hr_overtime_require_l1',
      'hr_overtime_annual_cap_hours',
    ]),
  ],
  handler: async (ctx, input: HrOvertimeSettingsSet): Promise<HrOvertimeSettings> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên đã đăng nhập mới thay đổi được cài đặt này');
    }
    const parsed = zHrOvertimeSettingsSet.parse(input);
    const previous = await readOvertimeSettings(ctx.trx, ctx.orgId);
    const nextRequireL1 = parsed.requireL1 ?? previous.requireL1;
    const nextAnnualCapHours: HrOvertimeAnnualCapHours = parsed.annualCapHours ?? previous.annualCapHours;

    await ctx.trx
      .updateTable('ludy_kernel.tenant')
      .set({
        hr_overtime_require_l1: nextRequireL1,
        hr_overtime_annual_cap_hours: nextAnnualCapHours,
      })
      .where('org_id', '=', ctx.orgId)
      .execute();

    ctx.audit({
      requireL1: nextRequireL1,
      previousRequireL1: previous.requireL1,
      annualCapHours: nextAnnualCapHours,
      previousAnnualCapHours: previous.annualCapHours,
    });
    return { requireL1: nextRequireL1, annualCapHours: nextAnnualCapHours };
  },
});

export const hrOvertimeCommands = [
  selfOvertimeSubmit,
  selfOvertimeCancel,
  overtimeApproveL1,
  overtimeApproveFinal,
  overtimeReject,
  overtimeCreditCompOff,
  overtimeSettingsSet,
];

export const hrOvertimeQueries = [
  selfOvertimeList,
  selfOvertimePreview,
  overtimeList,
  overtimeYtdSummary,
  overtimeSettingsGet,
];
