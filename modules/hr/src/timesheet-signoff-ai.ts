// SPDX-License-Identifier: AGPL-3.0-only
// Stage 19 S19-3 (#8007): Monthly timesheet pre-freeze AI source query and audit command.
// Computes deterministic blocker & anomaly facts with E1..En aliases; employee names are retained ONLY
// for local UI display and never sent to any LLM. Free-text dispute_reason, resolution_note, lock_note,
// and reopen_reason strings are strictly excluded from the prompt and added to forbiddenNames.
import { sql } from 'kysely';
import {
  HR_ERASED_NAME,
  HR_TIMESHEET_FREEZE_AI_STATES,
  zHrTimesheetFreezeAiAsk,
  zHrTimesheetFreezeAiAudit,
  type HrTimesheetConfirmationStatus,
  type HrTimesheetFreezeAiCounts,
  type HrTimesheetFreezeAiEmployeeItem,
  type HrTimesheetFreezeAiState,
  type HrTimesheetFreezePeriodState,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { assertLegalEntityAllowed, legalEntityScopeSql, userOf, vietnamDay } from './employees.ts';
import { monthEnd, monthStart } from './payroll-dates.ts';
import { STAFF_ROLES } from './self-helpers.ts';
import { loadVisibleEmployees, resolveManagerScope } from './shifts.ts';
import { loadDepartmentNameMap, loadManagedDepartmentSet } from './stage6b-shared.ts';

const FREEZE_FETCH_LIMIT = 200;
const PENDING_CORRECTION_STATUSES = ['pending', 'pending_l1', 'pending_final'] as const;

const STRUCTURAL_PROMPT_TOKENS = new Set([
  'draft',
  'published',
  'locked',
  'unopened',
  'pending',
  'confirmed',
  'disputed',
  'resolved',
  'none',
  'hr',
  'ot',
]);

const fixed2 = (value: string | number): string => money(value).toDecimalPlaces(2).toFixed(2);

export interface HrTimesheetFreezeAiSource {
  legalEntityId: string;
  month: string;
  todayVn: string;
  periodStatus: HrTimesheetFreezePeriodState;
  counts: HrTimesheetFreezeAiCounts;
  employees: HrTimesheetFreezeAiEmployeeItem[];
  forbiddenNames: string[];
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

export const timesheetFreezeAiSource = defineQuery({
  name: 'hr.timesheet_period.ai_source',
  input: zHrTimesheetFreezeAiAsk,
  access: STAFF_ROLES,
  sensitive: true,
  auditDetail: (input) => ({ scope: 'hr.timesheet_freeze_ai', month: input.month }),
  handler: async (ctx, input): Promise<HrTimesheetFreezeAiSource> => {
    const parsed = zHrTimesheetFreezeAiAsk.parse(input);
    if (parsed.legalEntityId !== undefined) {
      await assertLegalEntityAllowed(ctx, parsed.legalEntityId);
    }
    const { isAdmin, legalEntityId, managedDeptIds } = await resolveManagerScope(
      ctx,
      parsed.legalEntityId,
      parsed.departmentId,
    );
    await assertLegalEntityAllowed(ctx, legalEntityId);

    const now = new Date();
    const todayVn = vietnamDay(now);
    const start = monthStart(parsed.month);
    const end = monthEnd(parsed.month);

    let pendingCorrQ = ctx.trx
      .selectFrom('ludy_hr.attendance_correction_request')
      .select(sql<string>`count(*)`.as('n'))
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('attendance_date', '>=', start)
      .where('attendance_date', '<=', end)
      .where('status', 'in', [...PENDING_CORRECTION_STATUSES]);

    if (!isAdmin) {
      pendingCorrQ = pendingCorrQ.where('department_id', 'in', [...managedDeptIds]);
    }
    if (parsed.departmentId !== undefined) {
      pendingCorrQ = pendingCorrQ.where('department_id', '=', parsed.departmentId);
    }

    const [period, pendingCorrectionRow, entityRows, deptRows, { rows: aiRows }] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_hr.timesheet_period')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('month', '=', parsed.month)
        .executeTakeFirst(),
      pendingCorrQ.executeTakeFirstOrThrow(),
      ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id', 'name'])
        .where('org_id', '=', ctx.orgId)
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.department')
        .select(['id', 'name'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .execute(),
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

    const pendingCorrectionsCount = Number(pendingCorrectionRow.n);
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

    const aiStopped = aiRows[0]?.ai_stopped === true;
    const aiBudgetSpent = aiRows[0]?.budget_spent === true;

    if (!period) {
      return {
        legalEntityId,
        month: parsed.month,
        todayVn,
        periodStatus: 'unopened',
        counts: {
          month: parsed.month,
          periodStatus: 'unopened',
          deadlinePassed: false,
          totalEmployees: 0,
          totalMatchingEmployees: 0,
          truncated: false,
          pendingCount: 0,
          confirmedCount: 0,
          disputedCount: 0,
          resolvedCount: 0,
          missingCheckoutEmployees: 0,
          pendingCorrectionsCount,
          highLateOrEarlyCount: 0,
          highOtCount: 0,
          zeroWorkedDaysCount: 0,
          lockReady: false,
        },
        employees: [],
        forbiddenNames: [...forbiddenSet],
        aiStopped,
        aiBudgetSpent,
      };
    }

    addForbidden(period.lock_note, 3);
    addForbidden(period.reopen_reason, 3);

    const visibleEmps = isAdmin
      ? null
      : await loadVisibleEmployees(ctx.trx, ctx.orgId, legalEntityId);
    const activeVisibleIds = visibleEmps ? visibleEmps.map((e) => e.id) : [];

    const deptFilter = parsed.departmentId;
    const commonAggCols = [
      sql<string>`count(*)`.as('total_cnt'),
      sql<string>`count(*) filter (where tc.status = 'pending')`.as('pending_cnt'),
      sql<string>`count(*) filter (where tc.status = 'confirmed')`.as('confirmed_cnt'),
      sql<string>`count(*) filter (where tc.status = 'disputed')`.as('disputed_cnt'),
      sql<string>`count(*) filter (where tc.status = 'resolved')`.as('resolved_cnt'),
      sql<string>`count(*) filter (where (tc.late_count + tc.early_leave_count) >= 3)`.as(
        'high_late_or_early_cnt',
      ),
      sql<string>`count(*) filter (where (tc.ot_weekday_hours + tc.ot_weekend_hours + tc.ot_holiday_hours) >= 30)`.as(
        'high_ot_cnt',
      ),
      sql<string>`count(*) filter (where tc.worked_days <= 0 and tc.paid_leave_days <= 0)`.as(
        'zero_worked_days_cnt',
      ),
    ] as const;

    const runPeriodAggregates = () => {
      if (isAdmin) {
        let q = ctx.trx
          .selectFrom('ludy_hr.timesheet_confirmation as tc')
          .leftJoin('ludy_hr.payroll_employee as e', (j) =>
            j.onRef('e.org_id', '=', 'tc.org_id').onRef('e.id', '=', 'tc.employee_id'),
          )
          .select([
            ...commonAggCols,
            sql<string>`count(*) filter (where tc.missing_checkout_count > 0 and e.status = 'active' and e.erased_at is null)`.as(
              'missing_checkout_cnt',
            ),
          ])
          .where('tc.org_id', '=', ctx.orgId)
          .where('tc.period_id', '=', period.id);
        if (deptFilter !== undefined) {
          q = q.where('tc.department_id', '=', deptFilter);
        }
        return q.executeTakeFirstOrThrow();
      }

      const missingExpr =
        activeVisibleIds.length === 0
          ? sql<string>`'0'`
          : sql<string>`count(*) filter (where tc.missing_checkout_count > 0 and tc.employee_id in (${sql.join(activeVisibleIds)}))`;

      let q = ctx.trx
        .selectFrom('ludy_hr.timesheet_confirmation as tc')
        .select([...commonAggCols, missingExpr.as('missing_checkout_cnt')])
        .where('tc.org_id', '=', ctx.orgId)
        .where('tc.period_id', '=', period.id)
        .where('tc.department_id', 'in', [...managedDeptIds]);
      if (deptFilter !== undefined) {
        q = q.where('tc.department_id', '=', deptFilter);
      }
      return q.executeTakeFirstOrThrow();
    };

    let confQ = ctx.trx
      .selectFrom('ludy_hr.timesheet_confirmation as tc')
      .selectAll()
      .where('tc.org_id', '=', ctx.orgId)
      .where('tc.period_id', '=', period.id);
    if (!isAdmin) {
      confQ = confQ.where('tc.department_id', 'in', [...managedDeptIds]);
    }
    if (deptFilter !== undefined) {
      confQ = confQ.where('tc.department_id', '=', deptFilter);
    }

    const priorityExpr = sql<number>`(
      case when tc.status = 'disputed' then 120 when tc.status = 'pending' then 60 when tc.status = 'resolved' then 30 else 0 end
      + case when tc.missing_checkout_count > 0 then 100 else 0 end
      + case when tc.worked_days <= 0 and tc.paid_leave_days <= 0 then 25 else 0 end
      + case when (tc.late_count + tc.early_leave_count) >= 3 then 20 else 0 end
      + case when (tc.ot_weekday_hours + tc.ot_weekend_hours + tc.ot_holiday_hours) >= 30 then 15 else 0 end
    )`;

    const [confAggRow, scopedRows] = await Promise.all([
      runPeriodAggregates(),
      confQ.orderBy(priorityExpr, 'desc').orderBy('tc.employee_id', 'asc').limit(FREEZE_FETCH_LIMIT).execute(),
    ]);

    const totalMatchingEmployees = Math.max(scopedRows.length, Number(confAggRow.total_cnt));
    const empIds = [...new Set(scopedRows.map((r) => r.employee_id))];
    const deptIds = [
      ...new Set(scopedRows.map((r) => r.department_id).filter((id): id is string => id !== null)),
    ];

    const [deptMap, empMetaMap] = await Promise.all([
      loadDepartmentNameMap(ctx.trx, ctx.orgId, deptIds),
      (async (): Promise<Map<string, { displayName: string; isActive: boolean }>> => {
        const out = new Map<string, { displayName: string; isActive: boolean }>();
        if (empIds.length === 0) return out;
        if (isAdmin) {
          const empRows = await ctx.trx
            .selectFrom('ludy_hr.payroll_employee')
            .select(['id', 'display_name', 'status', 'erased_at', 'address'])
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', empIds)
            .where(legalEntityScopeSql('legal_entity_id'))
            .execute();
          for (const e of empRows) {
            const name = e.erased_at !== null ? HR_ERASED_NAME : e.display_name;
            addForbidden(e.display_name, 2);
            addForbidden(e.address, 3);
            out.set(e.id, {
              displayName: name,
              isActive: e.erased_at === null && e.status === 'active',
            });
          }
          return out;
        }
        const empIdSet = new Set(empIds);
        for (const e of visibleEmps ?? []) {
          if (empIdSet.has(e.id)) {
            addForbidden(e.display_name, 2);
            out.set(e.id, { displayName: e.display_name, isActive: true });
          }
        }
        return out;
      })(),
    ]);

    const pendingCount = Number(confAggRow.pending_cnt);
    const confirmedCount = Number(confAggRow.confirmed_cnt);
    const disputedCount = Number(confAggRow.disputed_cnt);
    const resolvedCount = Number(confAggRow.resolved_cnt);
    const missingCheckoutEmployees = Number(confAggRow.missing_checkout_cnt);
    const highLateOrEarlyCount = Number(confAggRow.high_late_or_early_cnt);
    const highOtCount = Number(confAggRow.high_ot_cnt);
    const zeroWorkedDaysCount = Number(confAggRow.zero_worked_days_cnt);

    const rawEntries: Array<{
      priority: number;
      employeeId: string;
      item: Omit<HrTimesheetFreezeAiEmployeeItem, 'alias'>;
    }> = [];

    for (const row of scopedRows) {
      addForbidden(row.dispute_reason, 3);
      addForbidden(row.resolution_note, 3);

      const status: HrTimesheetConfirmationStatus = row.status;
      const empMeta = empMetaMap.get(row.employee_id);
      const lateEarly = row.late_count + row.early_leave_count;
      const otTotal = money(row.ot_weekday_hours)
        .plus(money(row.ot_weekend_hours))
        .plus(money(row.ot_holiday_hours));
      const zeroWorked = money(row.worked_days).eq(0) && money(row.paid_leave_days).eq(0);

      const priority =
        (status === 'disputed' ? 120 : 0) +
        (row.missing_checkout_count > 0 ? 100 : 0) +
        (status === 'pending' ? 60 : 0) +
        (status === 'resolved' ? 30 : 0) +
        (zeroWorked ? 25 : 0) +
        (lateEarly >= 3 ? 20 : 0) +
        (otTotal.gte(30) ? 15 : 0);

      rawEntries.push({
        priority,
        employeeId: row.employee_id,
        item: {
          employeeId: row.employee_id,
          displayName: empMeta?.displayName ?? null,
          departmentName: row.department_id ? (deptMap.get(row.department_id)?.name ?? null) : null,
          confirmationStatus: status,
          standardDays: fixed2(row.standard_days),
          workedDays: fixed2(row.worked_days),
          workedHours: fixed2(row.worked_hours),
          paidLeaveDays: fixed2(row.paid_leave_days),
          unpaidDays: fixed2(row.unpaid_days),
          otWeekdayHours: fixed2(row.ot_weekday_hours),
          otWeekendHours: fixed2(row.ot_weekend_hours),
          otHolidayHours: fixed2(row.ot_holiday_hours),
          nightHours: fixed2(row.night_hours),
          lateCount: row.late_count,
          earlyLeaveCount: row.early_leave_count,
          missingCheckoutCount: row.missing_checkout_count,
          hasLinkedCorrection: row.correction_id !== null,
          hasDisputeReason: Boolean(row.dispute_reason && row.dispute_reason.trim() !== ''),
          hasResolutionNote: Boolean(row.resolution_note && row.resolution_note.trim() !== ''),
        },
      });
    }

    rawEntries.sort((a, b) => b.priority - a.priority || a.employeeId.localeCompare(b.employeeId));

    const employees: HrTimesheetFreezeAiEmployeeItem[] = rawEntries.map((entry, idx) => ({
      alias: `E${idx + 1}`,
      ...entry.item,
    }));

    const deadlinePassed = Boolean(
      period.status === 'published' &&
        period.deadline_at !== null &&
        new Date(period.deadline_at).getTime() <= now.getTime(),
    );
    const lockReady =
      period.status === 'published' &&
      pendingCount === 0 &&
      disputedCount === 0 &&
      missingCheckoutEmployees === 0 &&
      pendingCorrectionsCount === 0;

    const periodStatus: HrTimesheetFreezePeriodState = period.status;

    return {
      legalEntityId,
      month: parsed.month,
      todayVn,
      periodStatus,
      counts: {
        month: parsed.month,
        periodStatus,
        deadlinePassed,
        totalEmployees: totalMatchingEmployees,
        totalMatchingEmployees,
        truncated: totalMatchingEmployees > scopedRows.length,
        pendingCount,
        confirmedCount,
        disputedCount,
        resolvedCount,
        missingCheckoutEmployees,
        pendingCorrectionsCount,
        highLateOrEarlyCount,
        highOtCount,
        zeroWorkedDaysCount,
        lockReady,
      },
      employees,
      forbiddenNames: [...forbiddenSet],
      aiStopped,
      aiBudgetSpent,
    };
  },
});

export const timesheetFreezeAiAudit = defineCommand({
  name: 'hr.timesheet_period.ai_audit',
  input: zHrTimesheetFreezeAiAudit,
  risk: 'R0',
  sideEffect: 'none',
  access: STAFF_ROLES,
  handler: async (ctx, input): Promise<{ ok: true }> => {
    const callerUserId = userOf(ctx.actor);
    const isAdmin = ctx.role === 'owner' || ctx.role === 'admin';
    if (!isAdmin) {
      const managed = await loadManagedDepartmentSet(ctx.trx, ctx.orgId, callerUserId);
      if (managed.length === 0) {
        throw new DomainError(
          'FORBIDDEN',
          403,
          'Chỉ chủ sở hữu, quản trị viên hoặc quản lý bộ phận mới kiểm tra được bảng công trước khi khóa',
        );
      }
    }

    const parsed = zHrTimesheetFreezeAiAudit.parse(input);
    const aiStatus = (HR_TIMESHEET_FREEZE_AI_STATES as readonly string[]).includes(parsed.aiStatus)
      ? (parsed.aiStatus as HrTimesheetFreezeAiState)
      : 'failed';
    ctx.audit({
      aiStatus,
      month: parsed.month,
      periodStatus: parsed.periodStatus,
      totalEmployees: parsed.totalEmployees,
      pendingCount: parsed.pendingCount,
      disputedCount: parsed.disputedCount,
      missingCheckoutEmployees: parsed.missingCheckoutEmployees,
      pendingCorrectionsCount: parsed.pendingCorrectionsCount,
      lockReady: parsed.lockReady,
    });
    return { ok: true };
  },
});

export const hrTimesheetFreezeAiCommands = [timesheetFreezeAiAudit] as const;
export const hrTimesheetFreezeAiQueries = [timesheetFreezeAiSource] as const;
