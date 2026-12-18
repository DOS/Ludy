// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 9A (#6009): Self-service missed-punch / client-visit attendance correction requests
// with L1 -> final approval, shift/trip clean-match enrichment, and audited attendance_log updates.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  HR_APPROVAL_WAITING_EVENT,
  auditValue,
  tableWrite,
  zHrAttendanceCorrectionDecide,
  zHrAttendanceCorrectionList,
  zHrAttendanceCorrectionRef,
  zHrSelfAttendanceCorrectionList,
  zHrSelfAttendanceCorrectionSubmit,
  type HrAttendanceCorrectionActionResult,
  type HrAttendanceCorrectionDecide,
  type HrAttendanceCorrectionList,
  type HrAttendanceCorrectionRef,
  type HrAttendanceCorrectionStatus,
  type HrAttendanceCorrectionView,
  type HrSelfAttendanceCorrectionList,
  type HrSelfAttendanceCorrectionListResult,
  type HrSelfAttendanceCorrectionSubmit,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { lockEmployeeErasure, MANAGERS, resolveEntity, userOf } from './employees.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso } from './payroll-dates.ts';
import { lockOvertimeRun } from './payroll-run.ts';
import { assertL1Authority, assertNotSelfApprover, resolveSelfEmployee, selfNotLinked, STAFF_ROLES } from './self-helpers.ts';

const CORRECTION = hrManifest.tables.ludy_hr.attendance_correction_request;

const correctionNotFound = () =>
  new DomainError('HR_ATTENDANCE_CORRECTION_NOT_FOUND', 404, 'Không tìm thấy đơn giải trình công này');
const invalidCorrectionState = (msg: string) =>
  new DomainError('HR_ATTENDANCE_CORRECTION_INVALID_STATE', 409, msg);

interface RawCorrectionRow {
  id: string;
  legal_entity_id: string;
  employee_id: string;
  employee_name: string | null;
  department_id: string | null;
  department_name: string | null;
  attendance_log_id: string | null;
  kind: 'missed_checkin' | 'missed_checkout' | 'client_visit' | 'time_adjustment';
  attendance_date: Date | string;
  requested_check_in: Date | string | null;
  requested_check_out: Date | string | null;
  reason: string | null;
  status: HrAttendanceCorrectionStatus;
  l1_approver_user_id: string | null;
  l1_acted_at: Date | string | null;
  final_acted_by: string | null;
  final_acted_at: Date | string | null;
  decision_note: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function monthRange(month: string): { start: string; end: string } {
  const [yStr, mStr] = month.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { start: `${month}-01`, end: `${month}-${String(lastDay).padStart(2, '0')}` };
}

const MAX_ATTENDANCE_PAIR_SPAN_MS = 24 * 60 * 60 * 1000;

function elapsedMinutes(checkedInAt: Date, checkedOutAt: Date): number {
  const diff = Math.floor((checkedOutAt.getTime() - checkedInAt.getTime()) / 60_000);
  return Math.min(1440, Math.max(0, diff));
}

function assertValidCheckPair(checkIn: Date | null, checkOut: Date | null): void {
  if (!checkIn || !checkOut) return;
  const spanMs = checkOut.getTime() - checkIn.getTime();
  if (spanMs < 0) {
    throw new DomainError('HR_ATTENDANCE_TIME_INVALID', 422, 'Giờ check-out không thể sớm hơn giờ check-in');
  }
  if (spanMs > MAX_ATTENDANCE_PAIR_SPAN_MS) {
    throw new DomainError(
      'HR_ATTENDANCE_TIME_INVALID',
      422,
      'Khoảng thời gian giữa giờ check-in và giờ check-out không được vượt quá 24 giờ',
    );
  }
}

async function computeShiftTripMatchSets(
  trx: QueryContext['trx'],
  orgId: string,
  rows: readonly { employee_id: string; attendance_date: Date | string }[],
): Promise<{ shiftKeys: Set<string>; approvedTripsByEmp: Map<string, { startOn: string; endOn: string }[]> }> {
  const shiftKeys = new Set<string>();
  const approvedTripsByEmp = new Map<string, { startOn: string; endOn: string }[]>();
  if (rows.length === 0) return { shiftKeys, approvedTripsByEmp };

  const empIds = [...new Set(rows.map((r) => r.employee_id))];
  const dates = rows.map((r) => iso(r.attendance_date)).sort();
  const minDate = dates[0]!;
  const maxDate = dates[dates.length - 1]!;

  const [shiftRows, tripRows] = await Promise.all([
    trx
      .selectFrom('ludy_hr.shift_assignment')
      .select(['employee_id', 'work_date'])
      .where('org_id', '=', orgId)
      .where('employee_id', 'in', empIds)
      .where('work_date', '>=', minDate)
      .where('work_date', '<=', maxDate)
      .execute(),
    trx
      .selectFrom('ludy_hr.business_trip_request')
      .select(['employee_id', 'start_on', 'end_on'])
      .where('org_id', '=', orgId)
      .where('employee_id', 'in', empIds)
      .where('status', '=', 'approved')
      .where('end_on', '>=', minDate)
      .where('start_on', '<=', maxDate)
      .execute(),
  ]);

  for (const s of shiftRows) {
    shiftKeys.add(`${s.employee_id}:${iso(s.work_date)}`);
  }
  for (const tr of tripRows) {
    const arr = approvedTripsByEmp.get(tr.employee_id) ?? [];
    arr.push({ startOn: iso(tr.start_on), endOn: iso(tr.end_on) });
    approvedTripsByEmp.set(tr.employee_id, arr);
  }
  return { shiftKeys, approvedTripsByEmp };
}

async function queryCorrectionViews(
  trx: QueryContext['trx'],
  orgId: string,
  filters: {
    employeeId?: string;
    departmentIds?: readonly string[];
    legalEntityId?: string;
    month?: string;
    status?: HrAttendanceCorrectionStatus;
    statuses?: readonly HrAttendanceCorrectionStatus[];
    limit: number;
  },
): Promise<HrAttendanceCorrectionView[]> {
  let q = trx
    .selectFrom('ludy_hr.attendance_correction_request as c')
    .leftJoin('ludy_hr.department as d', (j) =>
      j.onRef('d.org_id', '=', 'c.org_id').onRef('d.id', '=', 'c.department_id'),
    )
    .select([
      'c.id',
      'c.legal_entity_id',
      'c.employee_id',
      sql<string | null>`ludy_hr.attendance_correction_employee_name(c.org_id, c.id)`.as('employee_name'),
      'c.department_id',
      'd.name as department_name',
      'c.attendance_log_id',
      'c.kind',
      'c.attendance_date',
      'c.requested_check_in',
      'c.requested_check_out',
      'c.reason',
      'c.status',
      'c.l1_approver_user_id',
      'c.l1_acted_at',
      'c.final_acted_by',
      'c.final_acted_at',
      'c.decision_note',
      'c.created_at',
      'c.updated_at',
    ])
    .where('c.org_id', '=', orgId)
    .orderBy(sql`CASE WHEN c.status IN ('pending', 'pending_l1', 'pending_final') THEN 0 ELSE 1 END`, 'asc')
    .orderBy('c.attendance_date', 'desc')
    .orderBy('c.created_at', 'desc')
    .limit(filters.limit);

  if (filters.employeeId) q = q.where('c.employee_id', '=', filters.employeeId);
  if (filters.departmentIds && filters.departmentIds.length > 0) {
    q = q.where('c.department_id', 'in', [...filters.departmentIds]);
  }
  if (filters.legalEntityId) q = q.where('c.legal_entity_id', '=', filters.legalEntityId);
  if (filters.month) {
    const { start, end } = monthRange(filters.month);
    q = q.where('c.attendance_date', '>=', start).where('c.attendance_date', '<=', end);
  }
  if (filters.status) q = q.where('c.status', '=', filters.status);
  if (filters.statuses && filters.statuses.length > 0) {
    q = q.where('c.status', 'in', [...filters.statuses]);
  }

  const rows = (await q.execute()) as RawCorrectionRow[];
  if (rows.length === 0) return [];
  const { shiftKeys, approvedTripsByEmp } = await computeShiftTripMatchSets(trx, orgId, rows);

  return rows.map((r) => {
    const erased = r.employee_name === null;
    const dateStr = iso(r.attendance_date);
    const matchesApprovedShift = shiftKeys.has(`${r.employee_id}:${dateStr}`);
    const trips = approvedTripsByEmp.get(r.employee_id) ?? [];
    const matchesApprovedTrip = trips.some((t) => dateStr >= t.startOn && dateStr <= t.endOn);
    const cleanMatch = matchesApprovedShift || matchesApprovedTrip;
    return {
      id: r.id,
      legalEntityId: r.legal_entity_id,
      employeeId: r.employee_id,
      employeeName: r.employee_name ?? '',
      departmentId: r.department_id,
      departmentName: r.department_name,
      attendanceLogId: r.attendance_log_id,
      kind: r.kind,
      attendanceDate: dateStr,
      requestedCheckIn: r.requested_check_in === null ? null : new Date(r.requested_check_in).toISOString(),
      requestedCheckOut: r.requested_check_out === null ? null : new Date(r.requested_check_out).toISOString(),
      reason: erased ? null : r.reason,
      status: r.status,
      l1ApproverUserId: r.l1_approver_user_id,
      l1ActedAt: r.l1_acted_at === null ? null : new Date(r.l1_acted_at).toISOString(),
      finalActedBy: r.final_acted_by,
      finalActedAt: r.final_acted_at === null ? null : new Date(r.final_acted_at).toISOString(),
      decisionNote: erased ? null : r.decision_note,
      matchesApprovedShift,
      matchesApprovedTrip,
      cleanMatch,
      createdAt: new Date(r.created_at).toISOString(),
      updatedAt: new Date(r.updated_at).toISOString(),
    };
  });
}

export async function loadPendingCorrectionAnomalies(
  trx: QueryContext['trx'],
  orgId: string,
  legalEntityId: string,
  month: string,
) {
  const rows = await queryCorrectionViews(trx, orgId, {
    legalEntityId,
    month,
    statuses: ['pending', 'pending_l1', 'pending_final'],
    limit: 200,
  });
  return rows.map((r) => ({
    requestId: r.id,
    employeeId: r.employeeId,
    employeeName: r.employeeName,
    attendanceDate: r.attendanceDate,
    kind: r.kind,
    status: r.status,
    matchesApprovedShift: r.matchesApprovedShift,
    matchesApprovedTrip: r.matchesApprovedTrip,
    cleanMatch: r.cleanMatch,
  }));
}

async function assertEmployeeNotErasedForCorrection(
  trx: QueryContext['trx'],
  orgId: string,
  requestId: string,
): Promise<void> {
  const { rows } = await sql<{ name: string | null }>`
    SELECT ludy_hr.attendance_correction_employee_name(${orgId}::uuid, ${requestId}::uuid) AS name
  `.execute(trx);
  if (!rows[0]?.name) {
    throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã được xóa theo yêu cầu');
  }
}

export const selfAttendanceCorrectionsList = defineQuery({
  name: 'hr.self.attendance.corrections.list',
  input: zHrSelfAttendanceCorrectionList,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input: HrSelfAttendanceCorrectionList): Promise<HrSelfAttendanceCorrectionListResult> => {
    const parsed = zHrSelfAttendanceCorrectionList.parse(input);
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

    const requests =
      emp && parsed.scope !== 'team'
        ? await queryCorrectionViews(ctx.trx, ctx.orgId, {
            employeeId: emp.id,
            ...(parsed.month ? { month: parsed.month } : {}),
            ...(parsed.status ? { status: parsed.status } : {}),
            limit: parsed.limit ?? 100,
          })
        : [];

    const teamPending =
      managedDeptIds.length > 0 && parsed.scope !== 'mine'
        ? (
            await queryCorrectionViews(ctx.trx, ctx.orgId, {
              departmentIds: managedDeptIds,
              statuses: ['pending', 'pending_l1'],
              ...(parsed.month ? { month: parsed.month } : {}),
              limit: parsed.limit ?? 100,
            })
          ).filter((r) => !emp || r.employeeId !== emp.id)
        : [];

    return { requests, teamPending };
  },
});

export const selfAttendanceCorrectionSubmit = defineCommand({
  name: 'hr.self.attendance.corrections.submit',
  input: zHrSelfAttendanceCorrectionSubmit,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'attendance_correction_request', [
      'org_id',
      'legal_entity_id',
      'employee_id',
      'department_id',
      'attendance_log_id',
      'kind',
      'attendance_date',
      'requested_check_in',
      'requested_check_out',
      'reason',
      'status',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrSelfAttendanceCorrectionSubmit): Promise<HrAttendanceCorrectionActionResult> => {
    const parsed = zHrSelfAttendanceCorrectionSubmit.parse(input);
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    await lockEmployeeErasure(ctx.trx, ctx.orgId, emp.id);
    const lockedEmp = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'legal_entity_id', 'department_id', 'status', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', emp.id)
      .executeTakeFirst();
    if (!lockedEmp || lockedEmp.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã được xóa theo yêu cầu');
    }
    if (lockedEmp.status !== 'active') {
      throw new DomainError('HR_EMPLOYEE_ENDED', 409, 'Nhân viên đã nghỉ việc, không thể gửi đơn giải trình công');
    }

    const existingPending = await ctx.trx
      .selectFrom('ludy_hr.attendance_correction_request')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .where('attendance_date', '=', parsed.attendanceDate)
      .where('status', 'in', ['pending', 'pending_l1', 'pending_final'])
      .executeTakeFirst();
    if (existingPending) {
      throw new DomainError(
        'HR_ATTENDANCE_CORRECTION_DUPLICATE',
        409,
        `Ngày ${parsed.attendanceDate} đã có đơn giải trình công đang chờ duyệt`,
      );
    }

    const existingLog = await ctx.trx
      .selectFrom('ludy_hr.attendance_log')
      .select(['id', 'checked_in_at', 'checked_out_at'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .where('work_date', '=', parsed.attendanceDate)
      .executeTakeFirst();

    const requestedCheckIn = parsed.requestedCheckIn ? new Date(parsed.requestedCheckIn) : null;
    const requestedCheckOut = parsed.requestedCheckOut ? new Date(parsed.requestedCheckOut) : null;
    assertValidCheckPair(
      requestedCheckIn ?? existingLog?.checked_in_at ?? null,
      requestedCheckOut ?? existingLog?.checked_out_at ?? null,
    );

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
        const mgr = await ctx.trx
          .selectFrom('ludy_kernel.tenant_member')
          .select('role')
          .where('org_id', '=', ctx.orgId)
          .where('user_id', '=', dept.manager_user_id)
          .executeTakeFirst();
        if (mgr && mgr.role !== 'viewer') {
          initialStatus = 'pending_l1';
        }
      }
    }

    const inserted = await ctx.trx
      .insertInto('ludy_hr.attendance_correction_request')
      .values({
        org_id: ctx.orgId,
        employee_id: emp.id,
        department_id: lockedEmp.department_id,
        attendance_log_id: existingLog?.id ?? null,
        kind: parsed.kind,
        attendance_date: parsed.attendanceDate,
        requested_check_in: requestedCheckIn,
        requested_check_out: requestedCheckOut,
        reason: parsed.reason,
        status: initialStatus,
        created_by: callerUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'attendance_log_id'])
      .executeTakeFirstOrThrow();

    await ctx.emit(HR_APPROVAL_WAITING_EVENT, {
      requestKind: 'correction',
      requestId: inserted.id,
      legalEntityId: lockedEmp.legal_entity_id,
    });

    ctx.audit({
      requestId: inserted.id,
      employeeId: emp.id,
      attendanceDate: parsed.attendanceDate,
      kind: parsed.kind,
      status: initialStatus,
      reason: auditValue(CORRECTION, 'reason', parsed.reason),
    });

    return {
      requestId: inserted.id,
      status: initialStatus,
      attendanceLogId: inserted.attendance_log_id,
    };
  },
});

export const selfAttendanceCorrectionCancel = defineCommand({
  name: 'hr.self.attendance.corrections.cancel',
  input: zHrAttendanceCorrectionRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: { requestId: string }) => ({ type: 'hr.attendance_correction_request', id: input.requestId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'attendance_correction_request', ['status', 'updated_at'])],
  handler: async (ctx, input: HrAttendanceCorrectionRef): Promise<HrAttendanceCorrectionActionResult> => {
    const parsed = zHrAttendanceCorrectionRef.parse(input);
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    const existing = await ctx.trx
      .selectFrom('ludy_hr.attendance_correction_request')
      .select(['id', 'employee_id', 'status', 'attendance_log_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.requestId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw correctionNotFound();
    if (existing.employee_id !== emp.id) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ nhân viên gửi đơn mới hủy được đơn giải trình công này');
    }
    if (existing.status !== 'pending' && existing.status !== 'pending_l1' && existing.status !== 'pending_final') {
      throw invalidCorrectionState('Chỉ hủy được đơn giải trình công đang chờ duyệt');
    }

    await ctx.trx
      .updateTable('ludy_hr.attendance_correction_request')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({ requestId: existing.id, employeeId: existing.employee_id, status: 'cancelled' });
    return {
      requestId: existing.id,
      status: 'cancelled',
      attendanceLogId: existing.attendance_log_id,
    };
  },
});

export const attendanceCorrectionsList = defineQuery({
  name: 'hr.attendance.corrections.list',
  input: zHrAttendanceCorrectionList,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input: HrAttendanceCorrectionList): Promise<HrAttendanceCorrectionView[]> => {
    const parsed = zHrAttendanceCorrectionList.parse(input);
    userOf(ctx.actor);
    const legalEntityId = await resolveEntity(ctx, parsed.legalEntityId);
    return queryCorrectionViews(ctx.trx, ctx.orgId, {
      legalEntityId,
      ...(parsed.month ? { month: parsed.month } : {}),
      ...(parsed.employeeId ? { employeeId: parsed.employeeId } : {}),
      ...(parsed.status ? { status: parsed.status } : {}),
      limit: parsed.limit ?? 100,
    });
  },
});

export const attendanceCorrectionApproveL1 = defineCommand({
  name: 'hr.attendance.corrections.approve_l1',
  input: zHrAttendanceCorrectionDecide,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: { requestId: string }) => ({ type: 'hr.attendance_correction_request', id: input.requestId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'attendance_correction_request', [
      'status',
      'l1_approver_user_id',
      'l1_acted_at',
      'decision_note',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrAttendanceCorrectionDecide): Promise<HrAttendanceCorrectionActionResult> => {
    const parsed = zHrAttendanceCorrectionDecide.parse(input);
    const callerUserId = userOf(ctx.actor);
    const preRead = await ctx.trx
      .selectFrom('ludy_hr.attendance_correction_request')
      .select(['id', 'employee_id', 'department_id', 'status', 'attendance_log_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.requestId)
      .executeTakeFirst();
    if (!preRead) throw correctionNotFound();

    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);
    await assertEmployeeNotErasedForCorrection(ctx.trx, ctx.orgId, preRead.id);
    const authority = await assertL1Authority(ctx.trx, ctx.orgId, callerUserId, preRead, ctx.now);
    if (preRead.status !== 'pending' && preRead.status !== 'pending_l1') {
      throw invalidCorrectionState('Chỉ duyệt cấp 1 được đơn giải trình đang chờ duyệt bước 1');
    }

    let q = ctx.trx
      .updateTable('ludy_hr.attendance_correction_request')
      .set({
        status: 'pending_final',
        l1_approver_user_id: callerUserId,
        l1_acted_at: ctx.now,
        ...(parsed.note !== undefined ? { decision_note: parsed.note } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', preRead.id)
      .where('status', 'in', ['pending', 'pending_l1']);
    if (authority === 'member') {
      if (preRead.department_id === null) {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ quản lý phòng ban hoặc quản trị viên mới duyệt được đơn này');
      }
      q = q.where(sql<boolean>`ludy_hr.lock_active_department_l1_actor(${ctx.orgId}::uuid, ${preRead.department_id}::uuid)`);
    }
    const updated = await q.executeTakeFirst();
    if (!updated || updated.numUpdatedRows === 0n) {
      throw invalidCorrectionState('Đơn giải trình công không ở trạng thái chờ duyệt bước 1');
    }

    const noted = parsed.note !== undefined;
    ctx.audit({
      requestId: preRead.id,
      employeeId: preRead.employee_id,
      authority,
      toStatus: 'pending_final',
      noted,
    });

    return {
      requestId: preRead.id,
      status: 'pending_final',
      attendanceLogId: preRead.attendance_log_id,
    };
  },
});

export const attendanceCorrectionApproveFinal = defineCommand({
  name: 'hr.attendance.corrections.approve_final',
  input: zHrAttendanceCorrectionDecide,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { requestId: string }) => ({ type: 'hr.attendance_correction_request', id: input.requestId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'attendance_log', [
      'org_id',
      'legal_entity_id',
      'employee_id',
      'work_date',
      'checked_in_at',
      'checked_out_at',
      'check_in_method',
      'worked_minutes',
      'status',
      'exception_status',
      'exception_decided_by',
      'exception_decided_at',
      'created_by',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'attendance_correction_request', [
      'attendance_log_id',
      'status',
      'final_acted_by',
      'final_acted_at',
      'decision_note',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrAttendanceCorrectionDecide): Promise<HrAttendanceCorrectionActionResult> => {
    const parsed = zHrAttendanceCorrectionDecide.parse(input);
    const callerUserId = userOf(ctx.actor);
    const role = (ctx.role ?? 'admin') as MemberRole;

    const preRead = await ctx.trx
      .selectFrom('ludy_hr.attendance_correction_request')
      .select(['id', 'legal_entity_id', 'employee_id', 'attendance_date', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.requestId)
      .executeTakeFirst();
    if (!preRead) throw correctionNotFound();

    const preMonth = iso(preRead.attendance_date).slice(0, 7);
    const preWorkDate = iso(preRead.attendance_date);
    const [preEmp, preLog] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_hr.payroll_employee')
        .select(['legal_entity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', preRead.employee_id)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_hr.attendance_log')
        .select(['legal_entity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', preRead.employee_id)
        .where('work_date', '=', preWorkDate)
        .executeTakeFirst(),
    ]);
    const preEntityIds = Array.from(
      new Set([
        preRead.legal_entity_id,
        ...(preEmp ? [preEmp.legal_entity_id] : []),
        ...(preLog ? [preLog.legal_entity_id] : []),
      ]),
    ).sort();
    for (const entityId of preEntityIds) {
      await lockOvertimeRun(ctx.trx, ctx.orgId, entityId, preMonth);
    }
    const selfApproved = await assertNotSelfApprover(ctx.trx, ctx.orgId, callerUserId, role, preRead.employee_id, true);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);
    const emp = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'legal_entity_id', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', preRead.employee_id)
      .executeTakeFirst();
    if (!emp || emp.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã được xóa theo yêu cầu');
    }

    const existing = await ctx.trx
      .selectFrom('ludy_hr.attendance_correction_request')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', preRead.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw correctionNotFound();
    if (existing.status !== 'pending_final') {
      throw invalidCorrectionState('Đơn giải trình công cần được quản lý cấp 1 duyệt trước khi duyệt chính thức');
    }

    const workDate = iso(existing.attendance_date);
    const workMonth = workDate.slice(0, 7);
    const logRow = await ctx.trx
      .selectFrom('ludy_hr.attendance_log')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .where('work_date', '=', workDate)
      .forUpdate()
      .executeTakeFirst();

    const lockEntityIds = Array.from(
      new Set([existing.legal_entity_id, emp.legal_entity_id, ...(logRow ? [logRow.legal_entity_id] : [])]),
    );
    const lockedRun = await ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', 'in', lockEntityIds)
      .where('month', '=', workMonth)
      .where('status', 'in', ['approved', 'paid', 'closed'])
      .limit(1)
      .executeTakeFirst();
    if (lockedRun) {
      throw invalidCorrectionState(
        'Kỳ lương tháng này đã được duyệt hoặc chi trả, không thể duyệt chốt đơn giải trình chấm công của tháng đã khóa',
      );
    }

    const nextCheckIn = existing.requested_check_in ?? logRow?.checked_in_at ?? null;
    const nextCheckOut = existing.requested_check_out ?? logRow?.checked_out_at ?? null;
    assertValidCheckPair(nextCheckIn, nextCheckOut);

    const workedMinutes =
      nextCheckIn && nextCheckOut ? elapsedMinutes(nextCheckIn, nextCheckOut) : logRow?.worked_minutes ?? null;
    const nextLogStatus = nextCheckIn && !nextCheckOut ? 'missing_checkout' : 'adjusted';

    let savedLogId: string;
    if (logRow) {
      const [updatedLog] = await ctx.trx
        .updateTable('ludy_hr.attendance_log')
        .set({
          checked_in_at: nextCheckIn,
          checked_out_at: nextCheckOut,
          worked_minutes: workedMinutes,
          status: nextLogStatus,
          ...(logRow.exception_status === 'pending'
            ? {
                exception_status: 'approved' as const,
                exception_decided_by: callerUserId,
                exception_decided_at: ctx.now,
              }
            : {}),
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', logRow.id)
        .returning(['id'])
        .execute();
      savedLogId = updatedLog!.id;
    } else {
      const [insertedLog] = await ctx.trx
        .insertInto('ludy_hr.attendance_log')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: emp.legal_entity_id,
          employee_id: emp.id,
          work_date: workDate,
          checked_in_at: nextCheckIn,
          checked_out_at: nextCheckOut,
          check_in_method: 'manual',
          worked_minutes: workedMinutes,
          status: nextLogStatus,
          created_by: callerUserId,
          updated_at: ctx.now,
        })
        .returning(['id'])
        .execute();
      savedLogId = insertedLog!.id;
    }

    await ctx.trx
      .updateTable('ludy_hr.attendance_correction_request')
      .set({
        status: 'approved',
        attendance_log_id: savedLogId,
        final_acted_by: callerUserId,
        final_acted_at: ctx.now,
        ...(parsed.note !== undefined ? { decision_note: parsed.note } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    const noted = parsed.note !== undefined;
    ctx.audit({
      requestId: existing.id,
      employeeId: existing.employee_id,
      attendanceDate: workDate,
      attendanceLogId: savedLogId,
      workedMinutes,
      selfApproved,
      noted,
    });

    return {
      requestId: existing.id,
      status: 'approved',
      attendanceLogId: savedLogId,
    };
  },
});

export const attendanceCorrectionReject = defineCommand({
  name: 'hr.attendance.corrections.reject',
  input: zHrAttendanceCorrectionDecide,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: { requestId: string }) => ({ type: 'hr.attendance_correction_request', id: input.requestId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'attendance_correction_request', [
      'status',
      'l1_approver_user_id',
      'l1_acted_at',
      'final_acted_by',
      'final_acted_at',
      'decision_note',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrAttendanceCorrectionDecide): Promise<HrAttendanceCorrectionActionResult> => {
    const parsed = zHrAttendanceCorrectionDecide.parse(input);
    const callerUserId = userOf(ctx.actor);
    const role = ctx.role as MemberRole | undefined;
    if (!role) throw new DomainError('FORBIDDEN', 403, 'Chưa xác định vai trò trong tổ chức');

    const preRead = await ctx.trx
      .selectFrom('ludy_hr.attendance_correction_request')
      .select(['id', 'employee_id', 'department_id', 'status', 'attendance_log_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.requestId)
      .executeTakeFirst();
    if (!preRead) throw correctionNotFound();

    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);
    await assertEmployeeNotErasedForCorrection(ctx.trx, ctx.orgId, preRead.id);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.attendance_correction_request')
      .select(['id', 'employee_id', 'department_id', 'status', 'attendance_log_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', preRead.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw correctionNotFound();
    if (existing.status !== 'pending' && existing.status !== 'pending_l1' && existing.status !== 'pending_final') {
      throw invalidCorrectionState('Chỉ từ chối được đơn giải trình công đang chờ duyệt');
    }

    let authority: 'l1' | 'owner' | 'admin';
    let selfApproved = false;
    if (role === 'owner' || role === 'admin') {
      selfApproved = await assertNotSelfApprover(ctx.trx, ctx.orgId, callerUserId, role, existing.employee_id, true);
      authority = role;
      await ctx.trx
        .updateTable('ludy_hr.attendance_correction_request')
        .set({
          status: 'rejected',
          final_acted_by: callerUserId,
          final_acted_at: ctx.now,
          ...(parsed.note !== undefined ? { decision_note: parsed.note } : {}),
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    } else {
      if (existing.status !== 'pending' && existing.status !== 'pending_l1') {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới từ chối được đơn chờ duyệt chính thức');
      }
      await assertL1Authority(ctx.trx, ctx.orgId, callerUserId, existing, ctx.now);
      authority = 'l1';
      if (existing.department_id === null) {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ quản lý phòng ban hoặc quản trị viên mới từ chối được đơn này');
      }
      const updated = await ctx.trx
        .updateTable('ludy_hr.attendance_correction_request')
        .set({
          status: 'rejected',
          l1_approver_user_id: callerUserId,
          l1_acted_at: ctx.now,
          ...(parsed.note !== undefined ? { decision_note: parsed.note } : {}),
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .where('status', 'in', ['pending', 'pending_l1'])
        .where(sql<boolean>`ludy_hr.lock_active_department_l1_actor(${ctx.orgId}::uuid, ${existing.department_id}::uuid)`)
        .executeTakeFirst();
      if (!updated || updated.numUpdatedRows === 0n) {
        throw invalidCorrectionState('Chỉ từ chối được đơn giải trình công đang chờ duyệt bước 1');
      }
    }

    const noted = parsed.note !== undefined;
    ctx.audit({
      requestId: existing.id,
      employeeId: existing.employee_id,
      authority,
      selfApproved,
      noted,
    });

    return {
      requestId: existing.id,
      status: 'rejected',
      attendanceLogId: existing.attendance_log_id,
    };
  },
});

export const hrAttendanceCorrectionCommands = [
  selfAttendanceCorrectionSubmit,
  selfAttendanceCorrectionCancel,
  attendanceCorrectionApproveL1,
  attendanceCorrectionApproveFinal,
  attendanceCorrectionReject,
];

export const hrAttendanceCorrectionQueries = [
  selfAttendanceCorrectionsList,
  attendanceCorrectionsList,
];
