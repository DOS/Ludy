// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 38A S38A-2 (#9862, docs/plan/payroll.md section 36):
// Deterministic branch understaffing gap detection and cross-branch floater candidate ranking.
// Zero LLM tokens; branch managers see only their managed branches; zero salary/wage fields exposed.
import { money } from '@ludy/l10n-vn';
import {
  vietnamToday,
  zHrShiftCoverageBranchGapsAsk,
  type HrShiftCoverageBranchFloaterCandidate,
  type HrShiftCoverageBranchGap,
  type HrShiftCoverageBranchGapsAsk,
  type HrShiftCoverageBranchGapsResult,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { STAFF_ROLES } from './leave-requests.ts';
import {
  evaluateLaborCodeArt107Caps,
  loadActiveOvertimeTotalsByEmployees,
  loadOrgAnnualOvertimeCap,
  shiftTemplateNetHours,
} from './overtime-caps.ts';
import {
  DAY_MS,
  addDaysLocalDate,
  computeShiftWindowMs,
  hasShortRestWithShift,
  isoDateOnly,
  loadShiftDeptNames,
  loadUnavailableSpans,
  mondayOfLocalWeek,
  resolveManagerScope,
  type CoverageAnalysisAssignment,
} from './shifts.ts';
import { loadWorkLocationLabels } from './work-locations.ts';

type Trx = QueryContext['trx'];

const MAX_BRANCH_GAP_SPAN_DAYS = 31;
const MAX_CANDIDATES_PER_GAP = 20;

export function dowSundayZero(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay();
}

export function diffDaysInclusive(dateFrom: string, dateTo: string): number {
  const [fy, fm, fd] = dateFrom.split('-').map(Number);
  const [ty, tm, td] = dateTo.split('-').map(Number);
  return Math.round((Date.UTC(ty!, tm! - 1, td!) - Date.UTC(fy!, fm! - 1, fd!)) / DAY_MS) + 1;
}

export function enumerateDates(dateFrom: string, dateTo: string): string[] {
  const count = diffDaysInclusive(dateFrom, dateTo);
  const dates: string[] = [];
  for (let i = 0; i < count; i += 1) {
    dates.push(addDaysLocalDate(dateFrom, i));
  }
  return dates;
}

interface CandidateEmployeeProfile {
  id: string;
  displayName: string;
  departmentId: string | null;
  homeLocationId: string | null;
  allowCrossBranchShifts: boolean;
}

export interface LoadBranchStaffingGapsArgs {
  legalEntityId: string;
  isAdmin: boolean;
  managedLocationIds: ReadonlySet<string>;
  managedDeptIds: ReadonlySet<string>;
  workLocationId?: string;
  departmentId?: string;
  dateFrom: string;
  dateTo: string;
  includeCandidates: boolean;
}

export async function loadBranchStaffingGaps(
  trx: Trx,
  orgId: string,
  args: LoadBranchStaffingGapsArgs,
): Promise<{
  gaps: HrShiftCoverageBranchGap[];
  criticalCount: number;
  warnCount: number;
  totalGaps: number;
}> {
  const {
    legalEntityId,
    isAdmin,
    managedLocationIds,
    managedDeptIds,
    workLocationId,
    departmentId,
    dateFrom,
    dateTo,
    includeCandidates,
  } = args;

  const locList = [...managedLocationIds];
  const deptList = [...managedDeptIds];

  let targetQ = trx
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
    .where('org_id', '=', orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('archived_at', 'is', null);

  if (workLocationId) {
    targetQ = targetQ.where('work_location_id', '=', workLocationId);
  }
  if (departmentId) {
    targetQ = targetQ.where('department_id', '=', departmentId);
  }
  if (!isAdmin) {
    if (locList.length > 0 && deptList.length > 0) {
      targetQ = targetQ.where((eb) =>
        eb.or([eb('work_location_id', 'in', locList), eb('department_id', 'in', deptList)]),
      );
    } else if (locList.length > 0) {
      targetQ = targetQ.where('work_location_id', 'in', locList);
    } else if (deptList.length > 0) {
      targetQ = targetQ.where('department_id', 'in', deptList);
    } else {
      return { gaps: [], criticalCount: 0, warnCount: 0, totalGaps: 0 };
    }
  }

  const targets = await targetQ.execute();
  if (targets.length === 0) {
    return { gaps: [], criticalCount: 0, warnCount: 0, totalGaps: 0 };
  }

  const extStart = addDaysLocalDate(mondayOfLocalWeek(dateFrom), -1);
  const extEnd = addDaysLocalDate(mondayOfLocalWeek(dateTo), 7);

  const [tplRows, assignRows] = await Promise.all([
    trx
      .selectFrom('ludy_hr.shift_template')
      .select([
        'id',
        'code',
        'name',
        'start_minute',
        'end_minute',
        'break_minutes',
        'crosses_midnight',
        'archived_at',
      ])
      .where('org_id', '=', orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .execute(),
    trx
      .selectFrom('ludy_hr.shift_assignment')
      .select(['id', 'employee_id', 'department_id', 'work_location_id', 'shift_template_id', 'work_date'])
      .where('org_id', '=', orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('work_date', '>=', extStart)
      .where('work_date', '<=', extEnd)
      .execute(),
  ]);

  const tplById = new Map(tplRows.map((t) => [t.id, t]));

  // Group targets by (work_location_id, department_id, shift_template_id) so a specific day_of_week
  // overrides the wildcard (day_of_week IS NULL) target cleanly.
  type TargetRow = (typeof targets)[number];
  const groups = new Map<
    string,
    {
      workLocationId: string | null;
      departmentId: string | null;
      shiftTemplateId: string;
      wildcard: TargetRow | null;
      byDow: Map<number, TargetRow>;
    }
  >();

  for (const t of targets) {
    const tpl = tplById.get(t.shift_template_id);
    if (!tpl || tpl.archived_at !== null) continue;
    const key = `${t.work_location_id ?? ''}|${t.department_id ?? ''}|${t.shift_template_id}`;
    let grp = groups.get(key);
    if (!grp) {
      grp = {
        workLocationId: t.work_location_id,
        departmentId: t.department_id,
        shiftTemplateId: t.shift_template_id,
        wildcard: null,
        byDow: new Map(),
      };
      groups.set(key, grp);
    }
    if (t.day_of_week === null) {
      grp.wildcard = t;
    } else {
      grp.byDow.set(t.day_of_week, t);
    }
  }

  const dates = enumerateDates(dateFrom, dateTo);
  const assignByDateTpl = new Map<string, Array<(typeof assignRows)[number]>>();
  for (const a of assignRows) {
    const d = isoDateOnly(a.work_date);
    if (d < dateFrom || d > dateTo) continue;
    const key = `${d}|${a.shift_template_id}`;
    const bucket = assignByDateTpl.get(key);
    if (bucket) bucket.push(a);
    else assignByDateTpl.set(key, [a]);
  }

  interface RawGap {
    targetId: string;
    workLocationId: string | null;
    departmentId: string | null;
    shiftTemplateId: string;
    workDate: string;
    dayOfWeek: number;
    assignedCount: number;
    minHeadcount: number;
    targetHeadcount: number;
    shortfallMin: number;
    shortfallTarget: number;
    severity: 'warn' | 'critical';
  }

  const rawGaps: RawGap[] = [];
  for (const d of dates) {
    const dow = dowSundayZero(d);
    for (const grp of groups.values()) {
      const target = grp.byDow.get(dow) ?? grp.wildcard;
      if (!target) continue;
      if (target.target_headcount <= 0 && target.min_headcount <= 0) continue;

      let assignedCount = 0;
      const dayTplAssigns = assignByDateTpl.get(`${d}|${grp.shiftTemplateId}`) ?? [];
      for (const a of dayTplAssigns) {
        if (grp.workLocationId !== null && a.work_location_id !== grp.workLocationId) continue;
        if (grp.departmentId !== null && a.department_id !== grp.departmentId) continue;
        assignedCount += 1;
      }

      if (assignedCount < target.target_headcount) {
        const severity = assignedCount < target.min_headcount ? 'critical' : 'warn';
        rawGaps.push({
          targetId: target.id,
          workLocationId: grp.workLocationId,
          departmentId: grp.departmentId,
          shiftTemplateId: grp.shiftTemplateId,
          workDate: d,
          dayOfWeek: dow,
          assignedCount,
          minHeadcount: target.min_headcount,
          targetHeadcount: target.target_headcount,
          shortfallMin: Math.max(0, target.min_headcount - assignedCount),
          shortfallTarget: Math.max(0, target.target_headcount - assignedCount),
          severity,
        });
      }
    }
  }

  if (rawGaps.length === 0) {
    return { gaps: [], criticalCount: 0, warnCount: 0, totalGaps: 0 };
  }

  let candidateProfiles: CandidateEmployeeProfile[] = [];
  let unavailRows: Awaited<ReturnType<typeof loadUnavailableSpans>> = [];
  let annualCapHours = await loadOrgAnnualOvertimeCap(trx, orgId);
  let otAcc: Awaited<ReturnType<typeof loadActiveOvertimeTotalsByEmployees>> = {
    dayHours: new Map(),
    monthHours: new Map(),
    yearHours: new Map(),
  };

  if (includeCandidates && isAdmin) {
    // NEVER query payroll_employment or payroll_line here (zero salary/wage fields).
    // Cross-branch candidate eligibility requires payroll_employee.allow_cross_branch_shifts
    // and cross-branch shift_assignment visibility for Art. 109 rest-gap checks, which are
    // admin-scoped under S38A-1 RLS; non-admin branch managers receive accurate staffing gaps
    // with candidates: [] rather than risking recommending non-floater or conflicting staff.
    const empRows = await trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'display_name', 'department_id', 'home_location_id', 'allow_cross_branch_shifts'])
      .where('org_id', '=', orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('status', '=', 'active')
      .where('erased_at', 'is', null)
      .execute();
    candidateProfiles = empRows.map((e) => ({
      id: e.id,
      displayName: e.display_name,
      departmentId: e.department_id,
      homeLocationId: e.home_location_id,
      allowCrossBranchShifts: Boolean(e.allow_cross_branch_shifts),
    }));

    const years = [...new Set(rawGaps.map((g) => g.workDate.slice(0, 4)))];
    const [unav, ot] = await Promise.all([
      loadUnavailableSpans(trx, orgId, legalEntityId, dateFrom, dateTo),
      loadActiveOvertimeTotalsByEmployees(
        trx,
        orgId,
        candidateProfiles.map((c) => c.id),
        years,
      ),
    ]);
    unavailRows = unav;
    otAcc = ot;
  }

  const [locLabels, deptNames] = await Promise.all([
    loadWorkLocationLabels(trx, orgId, [
      ...rawGaps.map((g) => g.workLocationId),
      ...candidateProfiles.map((c) => c.homeLocationId),
    ]),
    loadShiftDeptNames(trx, orgId, [
      ...rawGaps.map((g) => g.departmentId),
      ...candidateProfiles.map((c) => c.departmentId),
    ]),
  ]);

  const unavailByEmp = new Map<string, Array<{ startOn: string; endOn: string }>>();
  for (const u of unavailRows) {
    const list = unavailByEmp.get(u.employee_id) ?? [];
    list.push({ startOn: isoDateOnly(u.start_on), endOn: isoDateOnly(u.end_on) });
    unavailByEmp.set(u.employee_id, list);
  }

  const assignmentsByEmp = new Map<string, CoverageAnalysisAssignment[]>();
  const weeklyShiftCountByEmpWeek = new Map<string, number>();
  for (const a of assignRows) {
    const tpl = tplById.get(a.shift_template_id);
    if (!tpl) continue;
    const wd = isoDateOnly(a.work_date);
    const list = assignmentsByEmp.get(a.employee_id) ?? [];
    list.push({
      id: a.id,
      employeeId: a.employee_id,
      employeeName: '',
      departmentId: a.department_id,
      departmentName: null,
      shiftTemplateId: a.shift_template_id,
      shiftCode: tpl.code,
      shiftName: tpl.name,
      startMinute: tpl.start_minute,
      endMinute: tpl.end_minute,
      crossesMidnight: tpl.crosses_midnight,
      workDate: wd,
    });
    assignmentsByEmp.set(a.employee_id, list);

    const weekKey = `${a.employee_id}:${mondayOfLocalWeek(wd)}`;
    weeklyShiftCountByEmpWeek.set(weekKey, (weeklyShiftCountByEmpWeek.get(weekKey) ?? 0) + 1);
  }

  const zero = money(0);
  const gaps: HrShiftCoverageBranchGap[] = rawGaps.map((gap) => {
    const tpl = tplById.get(gap.shiftTemplateId)!;
    const loc = gap.workLocationId ? locLabels.get(gap.workLocationId) : undefined;
    const candidates: HrShiftCoverageBranchFloaterCandidate[] = [];

    if (includeCandidates && candidateProfiles.length > 0) {
      const { startMs, endMs } = computeShiftWindowMs(gap.workDate, {
        startMinute: tpl.start_minute,
        endMinute: tpl.end_minute,
        crossesMidnight: tpl.crosses_midnight,
      });
      const shiftHours = shiftTemplateNetHours(tpl);
      const gapWeek = mondayOfLocalWeek(gap.workDate);
      const gapMonth = gap.workDate.slice(0, 7);
      const gapYear = gap.workDate.slice(0, 4);

      const scored: Array<{ hasCritical: boolean; candidate: HrShiftCoverageBranchFloaterCandidate }> = [];

      for (const emp of candidateProfiles) {
        if (gap.departmentId !== null && emp.departmentId !== gap.departmentId) continue;

        const isCrossBranch = Boolean(
          gap.workLocationId && emp.homeLocationId && emp.homeLocationId !== gap.workLocationId,
        );
        if (isCrossBranch && !emp.allowCrossBranchShifts) continue;

        const empUnavail = unavailByEmp.get(emp.id);
        if (empUnavail?.some((u) => gap.workDate >= u.startOn && gap.workDate <= u.endOn)) continue;

        const empShifts = assignmentsByEmp.get(emp.id) ?? [];
        if (hasShortRestWithShift(empShifts, gap.workDate, startMs, endMs)) continue;

        const capEval = evaluateLaborCodeArt107Caps({
          normalShiftHoursToday: shiftHours,
          existingDailyOtHours: otAcc.dayHours.get(`${emp.id}:${gap.workDate}`) ?? zero,
          existingMonthlyOtHours: otAcc.monthHours.get(`${emp.id}:${gapMonth}`) ?? zero,
          existingAnnualOtHours: otAcc.yearHours.get(`${emp.id}:${gapYear}`) ?? zero,
          annualCapHours,
        });

        const homeLoc = emp.homeLocationId ? locLabels.get(emp.homeLocationId) : undefined;
        scored.push({
          hasCritical: capEval.hasCritical,
          candidate: {
            employeeId: emp.id,
            displayName: emp.displayName,
            departmentId: emp.departmentId,
            departmentName: emp.departmentId ? (deptNames.get(emp.departmentId) ?? null) : null,
            homeLocationId: emp.homeLocationId,
            homeLocationCode: homeLoc?.code ?? null,
            homeLocationName: homeLoc?.name ?? null,
            isCrossBranch,
            weeklyShiftCount: weeklyShiftCountByEmpWeek.get(`${emp.id}:${gapWeek}`) ?? 0,
            monthlyOtUsedHours: capEval.monthlyOtHours,
            monthlyOtRemainingHours: capEval.monthlyRemainingHours,
            annualOtUsedHours: capEval.annualOtHours,
            annualOtRemainingHours: capEval.annualRemainingHours,
            otCapWarnings: capEval.warnings,
          },
        });
      }

      scored.sort((a, b) => {
        if (a.hasCritical !== b.hasCritical) return a.hasCritical ? 1 : -1;
        if (a.candidate.otCapWarnings.length !== b.candidate.otCapWarnings.length) {
          return a.candidate.otCapWarnings.length - b.candidate.otCapWarnings.length;
        }
        if (a.candidate.isCrossBranch !== b.candidate.isCrossBranch) {
          return a.candidate.isCrossBranch ? 1 : -1;
        }
        if (a.candidate.weeklyShiftCount !== b.candidate.weeklyShiftCount) {
          return a.candidate.weeklyShiftCount - b.candidate.weeklyShiftCount;
        }
        const remDiff = money(b.candidate.monthlyOtRemainingHours).comparedTo(
          money(a.candidate.monthlyOtRemainingHours),
        );
        if (remDiff !== 0) return remDiff;
        const nameCmp = a.candidate.displayName.localeCompare(b.candidate.displayName);
        if (nameCmp !== 0) return nameCmp;
        return a.candidate.employeeId.localeCompare(b.candidate.employeeId);
      });

      for (const item of scored.slice(0, MAX_CANDIDATES_PER_GAP)) {
        candidates.push(item.candidate);
      }
    }

    return {
      targetId: gap.targetId,
      workLocationId: gap.workLocationId,
      workLocationCode: loc?.code ?? null,
      workLocationName: loc?.name ?? null,
      departmentId: gap.departmentId,
      departmentName: gap.departmentId ? (deptNames.get(gap.departmentId) ?? null) : null,
      shiftTemplateId: gap.shiftTemplateId,
      shiftCode: tpl.code,
      shiftName: tpl.name,
      workDate: gap.workDate,
      dayOfWeek: gap.dayOfWeek,
      assignedCount: gap.assignedCount,
      minHeadcount: gap.minHeadcount,
      targetHeadcount: gap.targetHeadcount,
      shortfallMin: gap.shortfallMin,
      shortfallTarget: gap.shortfallTarget,
      severity: gap.severity,
      candidates,
    };
  });

  gaps.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'critical' ? -1 : 1;
    const dateCmp = a.workDate.localeCompare(b.workDate);
    if (dateCmp !== 0) return dateCmp;
    const locCmp = (a.workLocationCode ?? '').localeCompare(b.workLocationCode ?? '');
    if (locCmp !== 0) return locCmp;
    return a.shiftCode.localeCompare(b.shiftCode);
  });

  let criticalCount = 0;
  let warnCount = 0;
  for (const g of gaps) {
    if (g.severity === 'critical') criticalCount += 1;
    else warnCount += 1;
  }

  return {
    gaps,
    criticalCount,
    warnCount,
    totalGaps: gaps.length,
  };
}

export const shiftCoverageBranchGaps = defineQuery({
  name: 'hr.shift.coverage.branchGaps',
  input: zHrShiftCoverageBranchGapsAsk,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input: HrShiftCoverageBranchGapsAsk): Promise<HrShiftCoverageBranchGapsResult> => {
    const parsed = zHrShiftCoverageBranchGapsAsk.parse(input);
    const { isAdmin, legalEntityId, managedDeptIds, managedLocationIds } = await resolveManagerScope(
      ctx,
      parsed.legalEntityId,
      parsed.departmentId,
      { allowLocationManagers: true, requestedWorkLocationId: parsed.workLocationId },
    );

    let dateFrom: string;
    let dateTo: string;
    if (parsed.dateFrom && parsed.dateTo) {
      if (diffDaysInclusive(parsed.dateFrom, parsed.dateTo) > MAX_BRANCH_GAP_SPAN_DAYS) {
        throw new DomainError(
          'VALIDATION',
          422,
          `Khoảng thời gian kiểm tra thiếu nhân sự tối đa ${MAX_BRANCH_GAP_SPAN_DAYS} ngày`,
        );
      }
      dateFrom = parsed.dateFrom;
      dateTo = parsed.dateTo;
    } else {
      const weekStart = parsed.weekStart ?? mondayOfLocalWeek(vietnamToday(new Date()));
      dateFrom = weekStart;
      dateTo = addDaysLocalDate(weekStart, 6);
    }

    const result = await loadBranchStaffingGaps(ctx.trx, ctx.orgId, {
      legalEntityId,
      isAdmin,
      managedLocationIds,
      managedDeptIds,
      ...(parsed.workLocationId !== undefined ? { workLocationId: parsed.workLocationId } : {}),
      ...(parsed.departmentId !== undefined ? { departmentId: parsed.departmentId } : {}),
      dateFrom,
      dateTo,
      includeCandidates: parsed.includeCandidates,
    });

    return {
      legalEntityId,
      dateFrom,
      dateTo,
      criticalCount: result.criticalCount,
      warnCount: result.warnCount,
      totalGaps: result.totalGaps,
      manageableLocationIds: [...managedLocationIds],
      gaps: result.gaps,
    };
  },
});

export const hrBranchGapQueries = [shiftCoverageBranchGaps] as const;
