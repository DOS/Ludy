// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 9A (#6009): OT compensatory leave (`comp_off_entry`) ledger with deterministic decimal.js math
// and SQL non-negative balance enforcement.
import { sql } from 'kysely';
import {
  tableWrite,
  vietnamToday,
  zHrCompOffAdjust,
  zHrCompOffList,
  zHrSelfCompOffBalanceAsk,
  type HrCompOffAdjust,
  type HrCompOffBalanceSummary,
  type HrCompOffEntryView,
  type HrCompOffList,
  type HrCompOffListResult,
  type HrSelfCompOffBalanceAsk,
  type HrSelfCompOffBalanceResult,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { lockEmployeeErasure, MANAGERS, resolveEntity, userOf } from './employees.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso } from './payroll-dates.ts';
import { assertNotSelfApprover, resolveSelfEmployee, STAFF_ROLES } from './self-helpers.ts';

function formatHours(val: ReturnType<typeof money>): string {
  const fixed = val.toDecimalPlaces(2).toFixed(2);
  const trimmed = fixed.replace(/\.?0+$/, '');
  return trimmed === '' || trimmed === '-0' ? '0' : trimmed;
}

export async function lockCompOffEmployee(
  trx: QueryContext['trx'],
  orgId: string,
  employeeId: string,
): Promise<void> {
  const key = `hr_comp_off:${orgId.toLowerCase()}:${employeeId.toLowerCase()}`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

/** Reads scheduled daily hours via a narrow definer helper (effective_from <= asOfDate, zero wage exposure). */
export async function resolveScheduledHoursPerDay(
  trx: QueryContext['trx'],
  orgId: string,
  employeeId: string,
  asOfDate: string,
): Promise<string> {
  const { rows } = await sql<{ hours: string | null }>`
    SELECT ludy_hr.employee_scheduled_hours_per_day(${orgId}::uuid, ${employeeId}::uuid, ${asOfDate}::date)::text AS hours
  `.execute(trx);
  const raw = rows[0]?.hours;
  if (!raw) return '8';
  const dec = money(raw);
  return dec.greaterThan(0) ? formatHours(dec) : '8';
}

export async function loadCompOffTotals(
  trx: QueryContext['trx'],
  orgId: string,
  employeeId: string,
): Promise<{
  balanceHours: string;
  totalCreditedHours: string;
  totalDebitedHours: string;
}> {
  const { rows } = await sql<{ balance: string; credited: string; debited: string }>`
    SELECT
      COALESCE(pg_catalog.sum(hours_delta), 0)::text AS balance,
      COALESCE(pg_catalog.sum(CASE WHEN hours_delta > 0 THEN hours_delta ELSE 0 END), 0)::text AS credited,
      COALESCE(pg_catalog.sum(CASE WHEN hours_delta < 0 THEN -hours_delta ELSE 0 END), 0)::text AS debited
    FROM ludy_hr.comp_off_entry
    WHERE org_id = ${orgId}::uuid
      AND employee_id = ${employeeId}::uuid
      AND status = 'active'
  `.execute(trx);

  const row = rows[0];
  return {
    balanceHours: formatHours(money(row?.balance ?? '0')),
    totalCreditedHours: formatHours(money(row?.credited ?? '0')),
    totalDebitedHours: formatHours(money(row?.debited ?? '0')),
  };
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

export async function creditOvertimeToCompOff(
  ctx: { trx: QueryContext['trx']; orgId: string; now: Date },
  args: {
    overtimeRequestId: string;
    legalEntityId: string;
    employeeId: string;
    hours: string;
    dayType: 'weekday' | 'weekend' | 'holiday';
    workDate: Date | string;
    actorUserId: string;
  },
): Promise<{ entryId: string; created: boolean }> {
  if (args.dayType !== 'weekend' && args.dayType !== 'holiday') {
    throw new DomainError(
      'HR_COMP_OFF_WEEKEND_HOLIDAY_ONLY',
      422,
      'Chỉ làm thêm vào ngày nghỉ hàng tuần hoặc ngày lễ mới quy đổi sang nghỉ bù được',
    );
  }
  await lockCompOffEmployee(ctx.trx, ctx.orgId, args.employeeId);
  const existing = await ctx.trx
    .selectFrom('ludy_hr.comp_off_entry')
    .select(['id'])
    .where('org_id', '=', ctx.orgId)
    .where('overtime_request_id', '=', args.overtimeRequestId)
    .where('status', '=', 'active')
    .executeTakeFirst();
  if (existing) {
    return { entryId: existing.id, created: false };
  }
  const inserted = await ctx.trx
    .insertInto('ludy_hr.comp_off_entry')
    .values({
      org_id: ctx.orgId,
      legal_entity_id: args.legalEntityId,
      employee_id: args.employeeId,
      hours_delta: money(args.hours).toDecimalPlaces(2).toFixed(2),
      source_kind: 'overtime_credit',
      overtime_request_id: args.overtimeRequestId,
      work_date: iso(args.workDate),
      status: 'active',
      created_by: args.actorUserId,
      created_at: ctx.now,
      updated_at: ctx.now,
    })
    .returning(['id'])
    .executeTakeFirstOrThrow();
  return { entryId: inserted.id, created: true };
}

export async function debitLeaveFromCompOff(
  ctx: { trx: QueryContext['trx']; orgId: string; now: Date },
  args: {
    leaveRequestId: string;
    legalEntityId: string;
    employeeId: string;
    days: string;
    workDate: Date | string;
    actorUserId: string;
  },
): Promise<{ entryId: string; hoursDebited: string }> {
  await lockCompOffEmployee(ctx.trx, ctx.orgId, args.employeeId);
  const existing = await ctx.trx
    .selectFrom('ludy_hr.comp_off_entry')
    .select(['id', 'hours_delta'])
    .where('org_id', '=', ctx.orgId)
    .where('leave_request_id', '=', args.leaveRequestId)
    .where('status', '=', 'active')
    .executeTakeFirst();
  if (existing) {
    return { entryId: existing.id, hoursDebited: formatHours(money(existing.hours_delta).abs()) };
  }
  const workDateStr = iso(args.workDate);
  const scheduled = await resolveScheduledHoursPerDay(ctx.trx, ctx.orgId, args.employeeId, workDateStr);
  const requiredHours = money(args.days).times(money(scheduled)).toDecimalPlaces(2);
  if (!requiredHours.greaterThan(0)) {
    throw new DomainError('HR_COMP_OFF_INVALID_HOURS', 422, 'Số giờ nghỉ bù quy đổi phải lớn hơn 0');
  }
  const totals = await loadCompOffTotals(ctx.trx, ctx.orgId, args.employeeId);
  if (money(totals.balanceHours).lessThan(requiredHours)) {
    throw new DomainError(
      'HR_COMP_OFF_INSUFFICIENT_BALANCE',
      422,
      `Số dư nghỉ bù (${totals.balanceHours} giờ) không đủ cho ${formatHours(requiredHours)} giờ yêu cầu`,
    );
  }
  const inserted = await ctx.trx
    .insertInto('ludy_hr.comp_off_entry')
    .values({
      org_id: ctx.orgId,
      legal_entity_id: args.legalEntityId,
      employee_id: args.employeeId,
      hours_delta: `-${requiredHours.toFixed(2)}`,
      source_kind: 'leave_debit',
      leave_request_id: args.leaveRequestId,
      work_date: workDateStr,
      status: 'active',
      created_by: args.actorUserId,
      created_at: ctx.now,
      updated_at: ctx.now,
    })
    .returning(['id'])
    .executeTakeFirstOrThrow();
  return { entryId: inserted.id, hoursDebited: formatHours(requiredHours) };
}

export async function assertSufficientCompOffForLeaveRequest(
  trx: QueryContext['trx'],
  orgId: string,
  employeeId: string,
  days: string,
  leaveStartDate: string,
): Promise<void> {
  await lockCompOffEmployee(trx, orgId, employeeId);
  const [scheduled, totals, reservedHours] = await Promise.all([
    resolveScheduledHoursPerDay(trx, orgId, employeeId, leaveStartDate),
    loadCompOffTotals(trx, orgId, employeeId),
    loadPendingCompOffReservedHours(trx, orgId, employeeId),
  ]);
  const requestedHours = money(days).times(money(scheduled)).toDecimalPlaces(2);
  const available = money(totals.balanceHours).minus(reservedHours);
  if (available.lessThan(requestedHours)) {
    throw new DomainError(
      'HR_COMP_OFF_INSUFFICIENT_BALANCE',
      422,
      `Số dư nghỉ bù khả dụng (${formatHours(available.lessThan(0) ? money('0') : available)} giờ) không đủ cho ${formatHours(requestedHours)} giờ yêu cầu`,
    );
  }
}

export const selfCompOffBalance = defineQuery({
  name: 'hr.self.comp_off.balance',
  input: zHrSelfCompOffBalanceAsk,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input: HrSelfCompOffBalanceAsk): Promise<HrSelfCompOffBalanceResult> => {
    const parsed = zHrSelfCompOffBalanceAsk.parse(input);
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) {
      return {
        linked: false,
        employeeId: null,
        balanceHours: '0',
        totalCreditedHours: '0',
        totalDebitedHours: '0',
        scheduledHoursPerDay: '8',
        availableLeaveDays: '0',
        entries: [],
      };
    }
    const today = vietnamToday(new Date());
    const [totals, reservedHours, scheduled, rows] = await Promise.all([
      loadCompOffTotals(ctx.trx, ctx.orgId, emp.id),
      loadPendingCompOffReservedHours(ctx.trx, ctx.orgId, emp.id),
      resolveScheduledHoursPerDay(ctx.trx, ctx.orgId, emp.id, today),
      ctx.trx
        .selectFrom('ludy_hr.comp_off_entry')
        .select([
          'id',
          'legal_entity_id',
          'employee_id',
          'hours_delta',
          'source_kind',
          'overtime_request_id',
          'leave_request_id',
          'work_date',
          'expires_on',
          'status',
          'note',
          'created_at',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', emp.id)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(parsed.limit ?? 50)
        .execute(),
    ]);
    const netAvailable = money(totals.balanceHours).minus(reservedHours);
    const availableHours = netAvailable.lessThan(0) ? money('0') : netAvailable;
    const availableLeaveDays = formatHours(availableHours.div(money(scheduled)));
    const entries: HrCompOffEntryView[] = rows.map((r) => ({
      id: r.id,
      legalEntityId: r.legal_entity_id,
      employeeId: r.employee_id,
      employeeName: emp.display_name,
      hoursDelta: formatHours(money(r.hours_delta)),
      sourceKind: r.source_kind,
      overtimeRequestId: r.overtime_request_id,
      leaveRequestId: r.leave_request_id,
      workDate: r.work_date === null ? null : iso(r.work_date),
      expiresOn: r.expires_on === null ? null : iso(r.expires_on),
      status: r.status,
      note: r.note,
      createdAt: new Date(r.created_at).toISOString(),
    }));
    return {
      linked: true,
      employeeId: emp.id,
      balanceHours: formatHours(availableHours),
      totalCreditedHours: totals.totalCreditedHours,
      totalDebitedHours: totals.totalDebitedHours,
      scheduledHoursPerDay: scheduled,
      availableLeaveDays,
      entries,
    };
  },
});

export const compOffList = defineQuery({
  name: 'hr.comp_off.list',
  input: zHrCompOffList,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input: HrCompOffList): Promise<HrCompOffListResult> => {
    const parsed = zHrCompOffList.parse(input);
    const legalEntityId = await resolveEntity(ctx, parsed.legalEntityId);
    const today = vietnamToday(new Date());

    let q = ctx.trx
      .selectFrom('ludy_hr.comp_off_entry as c')
      .leftJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'c.org_id').onRef('e.id', '=', 'c.employee_id'),
      )
      .select([
        'c.id',
        'c.legal_entity_id',
        'c.employee_id',
        sql<string | null>`CASE WHEN e.erased_at IS NULL THEN e.display_name ELSE NULL END`.as('employee_name'),
        'c.hours_delta',
        'c.source_kind',
        'c.overtime_request_id',
        'c.leave_request_id',
        'c.work_date',
        'c.expires_on',
        'c.status',
        sql<string | null>`CASE WHEN e.erased_at IS NULL THEN c.note ELSE NULL END`.as('note'),
        'c.created_at',
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.legal_entity_id', '=', legalEntityId)
      .orderBy('c.created_at', 'desc')
      .orderBy('c.id', 'desc')
      .limit(parsed.limit ?? 100);

    if (parsed.employeeId) {
      q = q.where('c.employee_id', '=', parsed.employeeId);
    }
    const rows = await q.execute();

    const empFilter = parsed.employeeId ? sql`AND c.employee_id = ${parsed.employeeId}::uuid` : sql``;
    const { rows: aggRows } = await sql<{
      employee_id: string;
      legal_entity_id: string;
      employee_name: string | null;
      balance_hours: string;
      credited_hours: string;
      debited_hours: string;
      scheduled_hours: string | null;
    }>`
      SELECT
        c.employee_id,
        c.legal_entity_id,
        CASE WHEN e.erased_at IS NULL THEN e.display_name ELSE NULL END AS employee_name,
        COALESCE(pg_catalog.sum(c.hours_delta), 0)::text AS balance_hours,
        COALESCE(pg_catalog.sum(CASE WHEN c.hours_delta > 0 THEN c.hours_delta ELSE 0 END), 0)::text AS credited_hours,
        COALESCE(pg_catalog.sum(CASE WHEN c.hours_delta < 0 THEN -c.hours_delta ELSE 0 END), 0)::text AS debited_hours,
        ludy_hr.employee_scheduled_hours_per_day(c.org_id, c.employee_id, ${today}::date)::text AS scheduled_hours
      FROM ludy_hr.comp_off_entry c
      LEFT JOIN ludy_hr.payroll_employee e
        ON e.org_id = c.org_id AND e.id = c.employee_id
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.legal_entity_id = ${legalEntityId}::uuid
        AND c.status = 'active'
        ${empFilter}
      GROUP BY c.org_id, c.employee_id, c.legal_entity_id, e.erased_at, e.display_name
      ORDER BY employee_name ASC NULLS LAST
    `.execute(ctx.trx);

    const balances: HrCompOffBalanceSummary[] = aggRows.map((item) => {
      const balanceDec = money(item.balance_hours);
      const scheduledDec =
        item.scheduled_hours && money(item.scheduled_hours).greaterThan(0) ? money(item.scheduled_hours) : money('8');
      return {
        employeeId: item.employee_id,
        employeeName: item.employee_name ?? '',
        legalEntityId: item.legal_entity_id,
        balanceHours: formatHours(balanceDec),
        totalCreditedHours: formatHours(money(item.credited_hours)),
        totalDebitedHours: formatHours(money(item.debited_hours)),
        scheduledHoursPerDay: formatHours(scheduledDec),
        availableLeaveDays: formatHours(balanceDec.div(scheduledDec)),
      };
    });

    const entries: HrCompOffEntryView[] = rows.map((r) => ({
      id: r.id,
      legalEntityId: r.legal_entity_id,
      employeeId: r.employee_id,
      employeeName: r.employee_name ?? '',
      hoursDelta: formatHours(money(r.hours_delta)),
      sourceKind: r.source_kind,
      overtimeRequestId: r.overtime_request_id,
      leaveRequestId: r.leave_request_id,
      workDate: r.work_date === null ? null : iso(r.work_date),
      expiresOn: r.expires_on === null ? null : iso(r.expires_on),
      status: r.status,
      note: r.note,
      createdAt: new Date(r.created_at).toISOString(),
    }));

    return {
      legalEntityId,
      balances,
      entries,
    };
  },
});

export const compOffAdjust = defineCommand({
  name: 'hr.comp_off.adjust',
  input: zHrCompOffAdjust,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input) => ({ type: 'hr.payroll_employee', id: input.employeeId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'comp_off_entry', [
      'org_id',
      'legal_entity_id',
      'employee_id',
      'hours_delta',
      'source_kind',
      'work_date',
      'status',
      'note',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrCompOffAdjust): Promise<HrCompOffEntryView> => {
    const parsed = zHrCompOffAdjust.parse(input);
    const callerUserId = userOf(ctx.actor);
    const role = ctx.role;
    if (!role) throw new DomainError('FORBIDDEN', 403, 'Chưa xác định vai trò trong tổ chức');

    await lockEmployeeErasure(ctx.trx, ctx.orgId, parsed.employeeId);
    await lockCompOffEmployee(ctx.trx, ctx.orgId, parsed.employeeId);

    const emp = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'legal_entity_id', 'display_name', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.employeeId)
      .executeTakeFirst();
    if (!emp) {
      throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên');
    }
    if (emp.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã được xóa theo yêu cầu');
    }
    await assertNotSelfApprover(ctx.trx, ctx.orgId, callerUserId, role, emp.id, true);

    const delta = money(parsed.hoursDelta).toDecimalPlaces(2);
    if (delta.isZero()) {
      throw new DomainError('HR_COMP_OFF_INVALID_HOURS', 422, 'Số giờ điều chỉnh nghỉ bù phải khác 0');
    }
    const totals = await loadCompOffTotals(ctx.trx, ctx.orgId, emp.id);
    const nextBalance = money(totals.balanceHours).plus(delta);
    if (nextBalance.lessThan(0)) {
      throw new DomainError(
        'HR_COMP_OFF_INSUFFICIENT_BALANCE',
        422,
        `Số dư nghỉ bù (${totals.balanceHours} giờ) không thể âm sau khi điều chỉnh`,
      );
    }

    const inserted = await ctx.trx
      .insertInto('ludy_hr.comp_off_entry')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: emp.legal_entity_id,
        employee_id: emp.id,
        hours_delta: delta.toFixed(2),
        source_kind: 'manual_adjustment',
        work_date: parsed.workDate ?? null,
        status: 'active',
        note: parsed.note ?? null,
        created_by: callerUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    const noted = parsed.note !== undefined;
    ctx.audit({
      entryId: inserted.id,
      employeeId: emp.id,
      legalEntityId: emp.legal_entity_id,
      hoursDelta: formatHours(delta),
      nextBalance: formatHours(nextBalance),
      noted,
    });

    return {
      id: inserted.id,
      legalEntityId: inserted.legal_entity_id,
      employeeId: inserted.employee_id,
      employeeName: emp.display_name,
      hoursDelta: formatHours(delta),
      sourceKind: inserted.source_kind,
      overtimeRequestId: inserted.overtime_request_id,
      leaveRequestId: inserted.leave_request_id,
      workDate: inserted.work_date === null ? null : iso(inserted.work_date),
      expiresOn: inserted.expires_on === null ? null : iso(inserted.expires_on),
      status: inserted.status,
      note: inserted.note,
      createdAt: new Date(inserted.created_at).toISOString(),
    };
  },
});

export const hrCompOffCommands = [compOffAdjust];
export const hrCompOffQueries = [selfCompOffBalance, compOffList];
