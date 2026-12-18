// SPDX-License-Identifier: AGPL-3.0-only
// Stage 18 S18-3 (#7866): Weekly shift schedule AI source query and audit command.
// Computes deterministic rest-gap (<12h), night-shift imbalance, YTD OT cap (200h/300h), and open-slot
// metrics with E1..En aliases; employee names are retained ONLY for local UI display and never sent to any LLM.
import { sql } from 'kysely';
import {
  HR_SHIFT_SCHEDULE_AI_STATES,
  vietnamToday,
  zHrShiftScheduleAiAsk,
  zHrShiftScheduleAiAudit,
  type HrShiftScheduleAiCounts,
  type HrShiftScheduleAiEmployeeItem,
  type HrShiftScheduleAiOpenSlotItem,
  type HrShiftScheduleAiState,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { defineCommand, defineQuery } from '@ludy/kernel-runtime';
import {
  MANAGERS,
  assertLegalEntityAllowed,
  legalEntityScopeSql,
  resolveEntity,
  userOf,
  vietnamDay,
} from './employees.ts';
import { loadBranchStaffingGaps } from './branch-gaps.ts';
import { evaluateAnnualOvertimeCap, readOvertimeSettings } from './overtime.ts';
import {
  SHORT_REST_MIN_MS,
  addDaysLocalDate,
  computeShiftWindowMs,
  isoDateOnly,
  mondayOfLocalWeek,
  nightOverlapMinutes,
} from './shifts.ts';
import { resolveWorkLocation } from './work-locations.ts';

const SCHEDULE_FETCH_LIMIT = 200;
const SHIFT_CODE_ASCII_RE = /^[A-Za-z0-9_-]{1,32}$/;

const STRUCTURAL_PROMPT_TOKENS = new Set([
  'draft',
  'published',
  'open',
  'filled',
  'closed',
  'cancelled',
  'pending',
  'approved',
  'rejected',
  'none',
  'hr',
  'ot',
  'ytd',
  'slot',
  'slots',
  'shift',
  'shifts',
  'week',
  'ca_hc',
  'ca_sang',
  'ca_chieu',
  'ca_dem',
]);

export interface HrShiftScheduleAiSource {
  legalEntityId: string;
  weekStart: string;
  weekEnd: string;
  todayVn: string;
  counts: HrShiftScheduleAiCounts;
  employees: HrShiftScheduleAiEmployeeItem[];
  openSlots: HrShiftScheduleAiOpenSlotItem[];
  forbiddenNames: string[];
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

function sanitizeShiftCode(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim().toUpperCase();
  if (SHIFT_CODE_ASCII_RE.test(trimmed)) return trimmed;
  const cleaned = trimmed.replace(/[^A-Z0-9_-]/g, '').slice(0, 32);
  return cleaned.length > 0 ? cleaned : 'SHIFT';
}

export const shiftScheduleAiSource = defineQuery({
  name: 'hr.shift.schedule_ai_source',
  input: zHrShiftScheduleAiAsk,
  access: MANAGERS,
  sensitive: true,
  auditDetail: () => ({ scope: 'hr.shift_schedule_ai' }),
  handler: async (ctx, input): Promise<HrShiftScheduleAiSource> => {
    userOf(ctx.actor);
    const parsed = zHrShiftScheduleAiAsk.parse(input);
    if (parsed.legalEntityId !== undefined) {
      await assertLegalEntityAllowed(ctx, parsed.legalEntityId);
    }
    const legalEntityId = await resolveEntity(ctx, parsed.legalEntityId);
    await assertLegalEntityAllowed(ctx, legalEntityId);
    const workLocationId =
      parsed.workLocationId !== undefined
        ? await resolveWorkLocation(ctx.trx, ctx.orgId, parsed.workLocationId, legalEntityId)
        : null;

    const now = new Date();
    const todayVn = vietnamDay(now);
    const weekStart = parsed.weekStart ?? mondayOfLocalWeek(todayVn || vietnamToday(now));
    const weekEnd = addDaysLocalDate(weekStart, 6);
    const extStart = addDaysLocalDate(weekStart, -1);
    const extEnd = addDaysLocalDate(weekEnd, 1);
    const otYear = weekStart.slice(0, 4);
    const fromMonth = `${otYear}-01`;
    const toMonth = `${otYear}-12`;

    let empCountQ = ctx.trx
      .selectFrom('ludy_hr.payroll_employee as e')
      .select(sql<string>`COUNT(*)::text`.as('cnt'))
      .where('e.org_id', '=', ctx.orgId)
      .where('e.legal_entity_id', '=', legalEntityId)
      .where('e.erased_at', 'is', null)
      .where('e.status', '=', 'active')
      .where(legalEntityScopeSql('e.legal_entity_id'));
    if (parsed.departmentId !== undefined) {
      empCountQ = empCountQ.where('e.department_id', '=', parsed.departmentId);
    }

    let empQ = ctx.trx
      .selectFrom('ludy_hr.payroll_employee as e')
      .select([
        'e.id',
        'e.display_name',
        'e.department_id',
        'e.address',
        'e.home_location_id',
        'e.allow_cross_branch_shifts',
      ])
      .where('e.org_id', '=', ctx.orgId)
      .where('e.legal_entity_id', '=', legalEntityId)
      .where('e.erased_at', 'is', null)
      .where('e.status', '=', 'active')
      .where(legalEntityScopeSql('e.legal_entity_id'));
    if (parsed.departmentId !== undefined) {
      empQ = empQ.where('e.department_id', '=', parsed.departmentId);
    }

    let assignQ = ctx.trx
      .selectFrom('ludy_hr.shift_assignment as a')
      .select([
        'a.id',
        'a.employee_id',
        'a.department_id',
        'a.work_location_id',
        'a.shift_template_id',
        'a.work_date',
        'a.publish_status',
        'a.note',
      ])
      .where('a.org_id', '=', ctx.orgId)
      .where('a.legal_entity_id', '=', legalEntityId)
      .where('a.work_date', '>=', extStart)
      .where('a.work_date', '<=', extEnd)
      .where(legalEntityScopeSql('a.legal_entity_id'));
    if (parsed.departmentId !== undefined) {
      assignQ = assignQ.where('a.department_id', '=', parsed.departmentId);
    }
    if (workLocationId !== null) {
      assignQ = assignQ.where('a.work_location_id', '=', workLocationId);
    }

    let openSlotQ = ctx.trx
      .selectFrom('ludy_hr.shift_open_slot as s')
      .select([
        's.id',
        's.department_id',
        's.work_location_id',
        's.cross_branch_allowed',
        's.shift_template_id',
        's.work_date',
        's.slots_needed',
        's.status',
        's.note',
      ])
      .where('s.org_id', '=', ctx.orgId)
      .where('s.legal_entity_id', '=', legalEntityId)
      .where('s.work_date', '>=', weekStart)
      .where('s.work_date', '<=', weekEnd)
      .where(legalEntityScopeSql('s.legal_entity_id'));
    if (parsed.departmentId !== undefined) {
      openSlotQ = openSlotQ.where('s.department_id', '=', parsed.departmentId);
    }
    if (workLocationId !== null) {
      openSlotQ = openSlotQ.where('s.work_location_id', '=', workLocationId);
    }

    const otAggQ = ctx.trx
      .selectFrom('ludy_hr.overtime_request as ot')
      .select(['ot.employee_id', sql<string>`COALESCE(SUM(ot.hours::numeric), 0)::text`.as('total_hours')])
      .where('ot.org_id', '=', ctx.orgId)
      .where('ot.legal_entity_id', '=', legalEntityId)
      .where('ot.month', '>=', fromMonth)
      .where('ot.month', '<=', toMonth)
      .where('ot.status', 'in', ['pending_l1', 'pending_final', 'approved'])
      .where(legalEntityScopeSql('ot.legal_entity_id'))
      .groupBy('ot.employee_id')
      .limit(SCHEDULE_FETCH_LIMIT);

    const [
      empCountRow,
      empRows,
      tplRows,
      assignRows,
      openSlotRows,
      otAggRows,
      deptRows,
      locationRows,
      entityRows,
      otSettings,
      branchGapSummary,
      { rows: aiRows },
    ] = await Promise.all([
      empCountQ.executeTakeFirst(),
      empQ.orderBy('e.display_name', 'asc').orderBy('e.id', 'asc').limit(SCHEDULE_FETCH_LIMIT).execute(),
      ctx.trx
        .selectFrom('ludy_hr.shift_template as t')
        .select(['t.id', 't.code', 't.start_minute', 't.end_minute', 't.crosses_midnight'])
        .where('t.org_id', '=', ctx.orgId)
        .where('t.legal_entity_id', '=', legalEntityId)
        .where(legalEntityScopeSql('t.legal_entity_id'))
        .limit(SCHEDULE_FETCH_LIMIT)
        .execute(),
      assignQ.orderBy('a.work_date', 'asc').orderBy('a.id', 'asc').limit(SCHEDULE_FETCH_LIMIT).execute(),
      openSlotQ.orderBy('s.work_date', 'asc').orderBy('s.id', 'asc').limit(SCHEDULE_FETCH_LIMIT).execute(),
      otAggQ.execute(),
      ctx.trx
        .selectFrom('ludy_hr.department')
        .select(['id', 'name'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.work_location')
        .select(['id', 'name', 'address'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .execute(),
      ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id', 'name'])
        .where('org_id', '=', ctx.orgId)
        .execute(),
      readOvertimeSettings(ctx.trx, ctx.orgId),
      loadBranchStaffingGaps(ctx.trx, ctx.orgId, {
        legalEntityId,
        isAdmin: true,
        managedLocationIds: new Set<string>(),
        managedDeptIds: new Set<string>(),
        ...(workLocationId !== null ? { workLocationId } : {}),
        ...(parsed.departmentId !== undefined ? { departmentId: parsed.departmentId } : {}),
        dateFrom: weekStart,
        dateTo: weekEnd,
        includeCandidates: false,
      }),
      sql<{ ai_stopped: boolean; budget_spent: boolean }>`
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
      `.execute(ctx.trx),
    ]);

    const slotIds = openSlotRows.map((s) => s.id);
    const claimRows =
      slotIds.length > 0
        ? await ctx.trx
            .selectFrom('ludy_hr.shift_open_claim as c')
            .select(['c.open_slot_id', 'c.status', 'c.note', 'c.review_note'])
            .where('c.org_id', '=', ctx.orgId)
            .where('c.legal_entity_id', '=', legalEntityId)
            .where('c.open_slot_id', 'in', slotIds)
            .where('c.status', 'in', ['pending', 'approved'])
            .where(legalEntityScopeSql('c.legal_entity_id'))
            .limit(SCHEDULE_FETCH_LIMIT)
            .execute()
        : [];

    const totalMatchingEmployees = Math.max(empRows.length, Number(empCountRow?.cnt ?? empRows.length));

    const forbiddenSet = new Set<string>();
    const addForbidden = (raw: string | null | undefined, minLength = 2) => {
      const trimmed = raw?.trim();
      if (
        trimmed &&
        trimmed.length >= minLength &&
        !STRUCTURAL_PROMPT_TOKENS.has(trimmed.toLowerCase())
      ) {
        forbiddenSet.add(trimmed);
      }
    };
    for (const ent of entityRows) addForbidden(ent.name, 3);
    for (const dept of deptRows) addForbidden(dept.name, 3);
    for (const loc of locationRows) {
      addForbidden(loc.name, 3);
      addForbidden(loc.address, 3);
    }
    for (const emp of empRows) {
      addForbidden(emp.display_name, 2);
      addForbidden(emp.address, 3);
    }
    for (const a of assignRows) addForbidden(a.note, 3);
    for (const s of openSlotRows) addForbidden(s.note, 3);
    for (const c of claimRows) {
      addForbidden(c.note, 3);
      addForbidden(c.review_note, 3);
    }

    const deptNameMap = new Map(deptRows.map((d) => [d.id, d.name]));
    const tplMap = new Map(tplRows.map((t) => [t.id, t]));
    const otHoursByEmp = new Map(otAggRows.map((r) => [r.employee_id, money(r.total_hours || '0')]));

    const assignByEmp = new Map<
      string,
      Array<{
        id: string;
        workDate: string;
        workLocationId: string | null;
        publishStatus: string;
        shiftCode: string;
        startMs: number;
        endMs: number;
        isNight: boolean;
      }>
    >();

    for (const a of assignRows) {
      const tpl = tplMap.get(a.shift_template_id);
      if (!tpl) continue;
      const workDate = isoDateOnly(a.work_date);
      const { startMs, endMs } = computeShiftWindowMs(workDate, {
        startMinute: tpl.start_minute,
        endMinute: tpl.end_minute,
        crossesMidnight: tpl.crosses_midnight,
      });
      const isNight =
        tpl.crosses_midnight || nightOverlapMinutes(new Date(startMs), new Date(endMs)) > 0;
      const list = assignByEmp.get(a.employee_id) ?? [];
      list.push({
        id: a.id,
        workDate,
        workLocationId: a.work_location_id ?? null,
        publishStatus: a.publish_status,
        shiftCode: sanitizeShiftCode(tpl.code),
        startMs,
        endMs,
        isNight,
      });
      assignByEmp.set(a.employee_id, list);
    }

    let totalAssignments = 0;
    let draftCount = 0;
    let publishedCount = 0;
    let restConflictCount = 0;
    let nightShiftCount = 0;
    let nearOtCapCount = 0;
    let exceedsOtCapCount = 0;
    let crossBranchFloaterCount = 0;

    const rawEmpEntries: Array<{
      priority: number;
      shiftCount: number;
      employeeId: string;
      item: Omit<HrShiftScheduleAiEmployeeItem, 'alias'>;
    }> = [];

    for (const emp of empRows) {
      const allWindow = [...(assignByEmp.get(emp.id) ?? [])].sort(
        (x, y) => x.startMs - y.startMs || x.id.localeCompare(y.id),
      );
      const weekAssigns = allWindow.filter((a) => a.workDate >= weekStart && a.workDate <= weekEnd);

      let empRestConflicts = 0;
      for (let i = 1; i < allWindow.length; i += 1) {
        const prev = allWindow[i - 1]!;
        const cur = allWindow[i]!;
        const inWeek =
          (cur.workDate >= weekStart && cur.workDate <= weekEnd) ||
          (prev.workDate >= weekStart && prev.workDate <= weekEnd);
        if (!inWeek) continue;
        if (prev.endMs > cur.startMs || cur.startMs - prev.endMs < SHORT_REST_MIN_MS) {
          empRestConflicts += 1;
        }
      }

      const empDrafts = weekAssigns.filter((a) => a.publishStatus === 'draft').length;
      const empNights = weekAssigns.filter((a) => a.isNight).length;
      const isCrossBranchFloater = weekAssigns.some(
        (a) =>
          a.workLocationId !== null &&
          emp.home_location_id !== null &&
          a.workLocationId !== emp.home_location_id,
      );
      if (isCrossBranchFloater) crossBranchFloaterCount += 1;

      totalAssignments += weekAssigns.length;
      draftCount += empDrafts;
      publishedCount += weekAssigns.length - empDrafts;
      restConflictCount += empRestConflicts;
      nightShiftCount += empNights;

      const ytdHours = otHoursByEmp.get(emp.id) ?? money(0);
      const annualEval = evaluateAnnualOvertimeCap(ytdHours, otSettings.annualCapHours);
      if (annualEval.nearAnnualCap) nearOtCapCount += 1;
      if (annualEval.exceedsAnnualCap) exceedsOtCapCount += 1;

      const annualOtHoursUsed = Number(ytdHours.toDecimalPlaces(1).toFixed());
      const shiftCodes = [...new Set(weekAssigns.map((a) => a.shiftCode))];
      const dates = [...new Set(weekAssigns.map((a) => a.workDate))].sort();

      const priority =
        (empRestConflicts > 0 ? 100 : 0) +
        (annualEval.exceedsAnnualCap ? 60 : annualEval.nearAnnualCap ? 40 : 0) +
        empNights * 5 +
        (empDrafts > 0 ? 10 : 0) +
        weekAssigns.length;

      rawEmpEntries.push({
        priority,
        shiftCount: weekAssigns.length,
        employeeId: emp.id,
        item: {
          employeeId: emp.id,
          displayName: emp.display_name,
          departmentName: emp.department_id ? (deptNameMap.get(emp.department_id) ?? null) : null,
          shiftCount: weekAssigns.length,
          draftCount: empDrafts,
          nightShiftCount: empNights,
          restConflictCount: empRestConflicts,
          annualOtHoursUsed,
          annualOtLimitHours: otSettings.annualCapHours,
          otCapPercent: annualEval.percentOfCap,
          nearOtCap: annualEval.nearAnnualCap,
          exceedsOtCap: annualEval.exceedsAnnualCap,
          shiftCodes,
          dates,
          isCrossBranchFloater,
        },
      });
    }

    // Night-shift concentration imbalance: when any night shifts exist and max - min >= 2 across active employees.
    let nightImbalanceCount = 0;
    if (nightShiftCount > 0 && rawEmpEntries.length >= 2) {
      const countsArr = rawEmpEntries.map((e) => e.item.nightShiftCount);
      const minNight = Math.min(...countsArr);
      const maxNight = Math.max(...countsArr);
      if (maxNight >= 2 && maxNight - minNight >= 2) {
        nightImbalanceCount = countsArr.filter((n) => n >= minNight + 2).length;
      }
    }

    rawEmpEntries.sort(
      (a, b) =>
        b.priority - a.priority ||
        b.shiftCount - a.shiftCount ||
        a.employeeId.localeCompare(b.employeeId),
    );

    const employees: HrShiftScheduleAiEmployeeItem[] = rawEmpEntries.map((entry, idx) => ({
      alias: `E${idx + 1}`,
      ...entry.item,
    }));

    const claimCountBySlot = new Map<string, { approved: number; pending: number }>();
    for (const c of claimRows) {
      const cur = claimCountBySlot.get(c.open_slot_id) ?? { approved: 0, pending: 0 };
      if (c.status === 'approved') cur.approved += 1;
      else if (c.status === 'pending') cur.pending += 1;
      claimCountBySlot.set(c.open_slot_id, cur);
    }

    let openSlotsCount = 0;
    let unfilledSlotsCount = 0;
    let pendingOpenClaimsCount = 0;
    const openSlots: HrShiftScheduleAiOpenSlotItem[] = [];

    for (const s of openSlotRows) {
      if (s.status === 'cancelled' || s.status === 'closed') continue;
      openSlotsCount += 1;
      const tpl = tplMap.get(s.shift_template_id);
      const countsForSlot = claimCountBySlot.get(s.id) ?? { approved: 0, pending: 0 };
      const remaining =
        s.status === 'open' ? Math.max(0, s.slots_needed - countsForSlot.approved) : 0;
      unfilledSlotsCount += remaining;
      pendingOpenClaimsCount += countsForSlot.pending;
      openSlots.push({
        workDate: isoDateOnly(s.work_date),
        shiftCode: sanitizeShiftCode(tpl?.code),
        slotsNeeded: s.slots_needed,
        remainingSlots: remaining,
        pendingClaimsCount: countsForSlot.pending,
        crossBranchAllowed: Boolean(s.cross_branch_allowed),
      });
    }

    return {
      legalEntityId,
      weekStart,
      weekEnd,
      todayVn,
      counts: {
        weekStart,
        weekEnd,
        totalEmployees: empRows.length,
        totalMatchingEmployees,
        truncated:
          totalMatchingEmployees > empRows.length ||
          assignRows.length >= SCHEDULE_FETCH_LIMIT ||
          openSlotRows.length >= SCHEDULE_FETCH_LIMIT ||
          claimRows.length >= SCHEDULE_FETCH_LIMIT,
        totalAssignments,
        draftCount,
        publishedCount,
        openSlotsCount,
        unfilledSlotsCount,
        pendingOpenClaimsCount,
        restConflictCount,
        nightShiftCount,
        nightImbalanceCount,
        nearOtCapCount,
        exceedsOtCapCount,
        understaffedGapsCount: branchGapSummary.totalGaps,
        criticalUnderstaffedGapsCount: branchGapSummary.criticalCount,
        crossBranchFloaterCount,
      },
      employees,
      openSlots,
      forbiddenNames: [...forbiddenSet],
      aiStopped: aiRows[0]?.ai_stopped === true,
      aiBudgetSpent: aiRows[0]?.budget_spent === true,
    };
  },
});

export const shiftScheduleAiAudit = defineCommand({
  name: 'hr.shift.schedule_ai',
  input: zHrShiftScheduleAiAudit,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  handler: async (ctx, input): Promise<{ ok: true }> => {
    const aiStatus = (HR_SHIFT_SCHEDULE_AI_STATES as readonly string[]).includes(input.aiStatus)
      ? (input.aiStatus as HrShiftScheduleAiState)
      : 'failed';
    ctx.audit({
      aiStatus,
      totalAssignments: input.totalAssignments,
      draftCount: input.draftCount,
      unfilledSlotsCount: input.unfilledSlotsCount,
      pendingOpenClaimsCount: input.pendingOpenClaimsCount,
      restConflictCount: input.restConflictCount,
      nightImbalanceCount: input.nightImbalanceCount,
      nearOtCapCount: input.nearOtCapCount,
    });
    return { ok: true };
  },
});

export const hrShiftAiCommands = [shiftScheduleAiAudit] as const;
export const hrShiftAiQueries = [shiftScheduleAiSource] as const;
