// SPDX-License-Identifier: AGPL-3.0-only
// Stage 37 S37-1 (#9727): Strictly content-free, PDPL-safe native HR notifications (In-App, Web Push, and Mobile Push).
// Zero VND amounts, zero employee names, and zero PII ever enter notification detail or push payloads.
// All writes flow through Runtime.execute() -> notifyMembers(), and all reads in system context go through
// worker-only SECURITY DEFINER helpers preserving ludy_hr.* user-only RLS.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import { notifyMembers, outboxEvent } from '@ludy/kernel';
import {
  HR_APPROVAL_WAITING_EVENT,
  HR_APPROVAL_WAITING_KIND,
  HR_ATTENDANCE_REMINDER_EVENT,
  HR_ATTENDANCE_REMINDER_KIND,
  HR_CERTIFICATE_RENEWAL_DUE_KIND,
  HR_CHAT_QUIET_END_HOUR_VN,
  HR_CHAT_QUIET_START_HOUR_VN,
  HR_NOTIFYING_EVENTS,
  HR_PAYSLIP_PUBLISHED_EVENT,
  HR_PAYSLIP_PUBLISHED_KIND,
  HR_SHIFT_PUBLISHED_EVENT,
  HR_SHIFT_PUBLISHED_KIND,
  HR_TIMESHEET_PUBLISHED_EVENT,
  HR_TIMESHEET_PUBLISHED_KIND,
  isEffectiveHoliday,
  isEffectiveWorkday,
  localDateInTimeZone,
  resolveOrgTimezone,
  zHrApprovalWaitingEventPayload,
  zHrCertificateRenewalSweepInput,
  zHrCertificateRenewalSweepResult,
  zHrNotificationDispatchInput,
  zHrNotificationRemindersSweepInput,
  zHrNotificationRemindersSweepResult,
  zHrPayslipPublishedEventPayload,
  zHrShiftPublishedEventPayload,
  zHrTimesheetPublishedEventPayload,
  type HrCertificateRenewalSweepInput,
  type HrCertificateRenewalSweepResult,
  type HrNotificationRemindersSweepInput,
  type HrNotificationRemindersSweepResult,
  type OrgHolidayOverrideEntry,
} from '@ludy/kernel-contract';
import { diffCalendarDays, parseIsoCalendarDate } from '@ludy/l10n-vn';
import { DomainError, defineCommand, type CommandContext } from '@ludy/kernel-runtime';
import { orgIncludeVietnamHolidays } from './holidays.ts';
import { isoDate } from './payroll-dates.ts';
import { VN_OFFSET_MS } from './shifts.ts';

export { HR_NOTIFYING_EVENTS };

type Workweek = 'mon_fri' | 'mon_sat' | 'all_days';

const DEFAULT_CHECKIN_REMINDER_MINUTE_VN = 9 * 60;
const DEFAULT_CHECKOUT_REMINDER_MINUTE_VN = 17 * 60 + 30;

interface VnClock {
  evaluatedAtIso: string;
  dateVn: string;
  minuteOfDayVn: number;
  quietHours: boolean;
}

interface HrNotificationRemindersSnapshot {
  members: ReadonlyArray<{ user_id: string; role: MemberRole; le_scope: readonly string[] }>;
  employees: ReadonlyArray<{
    id: string;
    legal_entity_id: string;
    user_id: string;
    status: string;
    ended_on: string | Date | null;
  }>;
  holidays: ReadonlyArray<{
    id: string;
    legal_entity_id: string;
    override_date: string | Date;
    kind: string;
  }>;
  shiftAssignments: ReadonlyArray<{
    employee_id: string;
    start_minute: number;
    end_minute: number;
    grace_late_minutes: number;
    grace_early_minutes: number;
    crosses_midnight: boolean;
  }>;
  attendanceLogs: ReadonlyArray<{
    employee_id: string;
    checked_in_at: Date | string | null;
    checked_out_at: Date | string | null;
    status: string;
  }>;
  approvedLeaves: ReadonlyArray<{ employee_id: string }>;
}

function resolveVnClock(now: Date): VnClock {
  const vnDate = new Date(now.getTime() + VN_OFFSET_MS);
  const dateVn = vnDate.toISOString().slice(0, 10);
  const hourVn = vnDate.getUTCHours();
  const minuteVn = vnDate.getUTCMinutes();
  const quietHours = hourVn >= HR_CHAT_QUIET_START_HOUR_VN || hourVn < HR_CHAT_QUIET_END_HOUR_VN;
  return {
    evaluatedAtIso: now.toISOString(),
    dateVn,
    minuteOfDayVn: hourVn * 60 + minuteVn,
    quietHours,
  };
}

function groupByLegalEntity(
  rows: ReadonlyArray<{ user_id: string; legal_entity_id: string }>,
): Map<string, string[]> {
  const byLe = new Map<string, string[]>();
  for (const row of rows) {
    const list = byLe.get(row.legal_entity_id) ?? [];
    list.push(row.user_id);
    byLe.set(row.legal_entity_id, list);
  }
  return byLe;
}

export const hrNotificationDispatch = defineCommand({
  name: 'hr.notification.dispatch',
  input: zHrNotificationDispatchInput,
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  handler: async (ctx: CommandContext, input): Promise<{ sent: number }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Only a system actor may dispatch HR notifications');
    }

    const event = await outboxEvent(ctx, input.eventId);
    if (!event) return { sent: 0 };

    // Attendance reminders are written atomically in hr.notification.reminders_sweep with event_id set so
    // the notify handler can enqueue Web Push and Native Push for them without duplicating notification rows.
    if (event.type === HR_ATTENDANCE_REMINDER_EVENT) {
      return { sent: 0 };
    }

    if (event.type === HR_APPROVAL_WAITING_EVENT) {
      const parsed = zHrApprovalWaitingEventPayload.safeParse(event.payload);
      if (!parsed.success) return { sent: 0 };
      const { requestKind, requestId, legalEntityId, branchManagerUserId, departmentManagerUserId } =
        parsed.data;

      // Stage 39B S39B-2 (#10651), Stage 39C S39C-2 (#10856) & Stage 39D S39D-2 (#11136):
      // staff_expense, commission_statement, payroll_budget_overrun & hiring_budget_alert
      // recipient routing uses kernel membership + LE scope directly under ludy_worker
      // (zero SQL migrations, zero user_account access, strictly content-free detail: {}).
      if (
        requestKind === 'staff_expense' ||
        requestKind === 'commission_statement' ||
        requestKind === 'payroll_budget_overrun' ||
        requestKind === 'hiring_budget_alert'
      ) {
        const tenant = await ctx.trx
          .selectFrom('ludy_kernel.tenant')
          .select(['status', 'apps_off'])
          .where('org_id', '=', ctx.orgId)
          .executeTakeFirst();
        if (!tenant || tenant.status !== 'active' || tenant.apps_off.includes('hr')) {
          return { sent: 0 };
        }

        // payroll_budget_overrun is strictly owner/admin only (zero money notifications to L1/branch managers).
        const allowedManagers: string[] = [];
        if (requestKind === 'staff_expense' && branchManagerUserId) {
          allowedManagers.push(branchManagerUserId);
        } else if (requestKind === 'commission_statement' && departmentManagerUserId) {
          allowedManagers.push(departmentManagerUserId);
        } else if (requestKind === 'hiring_budget_alert') {
          if (departmentManagerUserId) allowedManagers.push(departmentManagerUserId);
          if (branchManagerUserId) allowedManagers.push(branchManagerUserId);
        }

        const { rows: recipientRows } = await sql<{ user_id: string }>`
          SELECT m.user_id
          FROM ludy_kernel.tenant_member m
          WHERE m.org_id = ${ctx.orgId}::uuid
            AND (
              m.role IN ('owner', 'admin')
              OR (
                ${allowedManagers.length > 0}::boolean
                AND m.user_id = ANY(${allowedManagers}::uuid[])
                AND m.role = 'member'
              )
            )
            AND (
              NOT EXISTS (
                SELECT 1 FROM ludy_kernel.role_assignment ra
                WHERE ra.org_id = m.org_id AND ra.user_id = m.user_id
              )
              OR EXISTS (
                SELECT 1 FROM ludy_kernel.role_assignment ra
                WHERE ra.org_id = m.org_id
                  AND ra.user_id = m.user_id
                  AND (ra.legal_entity_id IS NULL OR ra.legal_entity_id = ${legalEntityId}::uuid)
              )
            )
        `.execute(ctx.trx);

        const users = recipientRows.map((r) => r.user_id);
        if (users.length === 0) return { sent: 0 };

        const subjectType =
          requestKind === 'staff_expense'
            ? 'hr.staff_expense_request'
            : requestKind === 'commission_statement'
              ? 'hr.commission_statement_line'
              : requestKind === 'payroll_budget_overrun'
                ? 'hr.payroll_budget_plan'
                : 'hr.headcount_budget_line';

        const dedupeKey =
          requestKind === 'payroll_budget_overrun' || requestKind === 'hiring_budget_alert'
            ? `hr_approval_waiting:${requestKind}:${requestId}:${event.id}`
            : `hr_approval_waiting:${requestKind}:${requestId}`;

        const sent = await notifyMembers(ctx, {
          kind: HR_APPROVAL_WAITING_KIND,
          users,
          key: dedupeKey,
          subject: {
            type: subjectType,
            id: requestId,
          },
          legalEntityId,
          detail: {},
          eventId: event.id,
          actor: event.actor,
        });
        return { sent };
      }

      const { rows } = await sql<{ user_id: string; legal_entity_id: string }>`
        SELECT user_id, legal_entity_id
        FROM ludy_hr.notification_approval_recipients(${requestKind}::text, ${requestId}::uuid)
      `.execute(ctx.trx);
      if (rows.length === 0) return { sent: 0 };

      let sent = 0;
      for (const [leId, users] of groupByLegalEntity(rows)) {
        sent += await notifyMembers(ctx, {
          kind: HR_APPROVAL_WAITING_KIND,
          users,
          key: `hr_approval_waiting:${requestKind}:${requestId}`,
          subject: { type: `hr.${requestKind}_request`, id: requestId },
          legalEntityId: leId,
          detail: {},
          eventId: event.id,
          actor: event.actor,
        });
      }
      return { sent };
    }

    if (event.type === HR_TIMESHEET_PUBLISHED_EVENT) {
      const parsed = zHrTimesheetPublishedEventPayload.safeParse(event.payload);
      if (!parsed.success) return { sent: 0 };
      const { periodId } = parsed.data;

      const { rows } = await sql<{ user_id: string; legal_entity_id: string }>`
        SELECT user_id, legal_entity_id
        FROM ludy_hr.notification_publish_recipients(
          'timesheet_published'::text,
          ${periodId}::uuid,
          NULL::uuid,
          NULL::date,
          NULL::uuid
        )
      `.execute(ctx.trx);
      if (rows.length === 0) return { sent: 0 };

      let sent = 0;
      for (const [legalEntityId, users] of groupByLegalEntity(rows)) {
        sent += await notifyMembers(ctx, {
          kind: HR_TIMESHEET_PUBLISHED_KIND,
          users,
          key: `hr_timesheet_published:${periodId}`,
          subject: { type: 'hr.timesheet_period', id: periodId },
          legalEntityId,
          detail: {},
          eventId: event.id,
          actor: null,
        });
      }
      return { sent };
    }

    if (event.type === HR_SHIFT_PUBLISHED_EVENT) {
      const parsed = zHrShiftPublishedEventPayload.safeParse(event.payload);
      if (!parsed.success) return { sent: 0 };
      const { legalEntityId, weekStart } = parsed.data;
      const departmentId = parsed.data.departmentId ?? null;

      const { rows } = await sql<{ user_id: string; legal_entity_id: string }>`
        SELECT user_id, legal_entity_id
        FROM ludy_hr.notification_publish_recipients(
          'shift_published'::text,
          NULL::uuid,
          ${legalEntityId}::uuid,
          ${weekStart}::date,
          ${departmentId}::uuid
        )
      `.execute(ctx.trx);
      if (rows.length === 0) return { sent: 0 };

      let sent = 0;
      for (const [leId, users] of groupByLegalEntity(rows)) {
        sent += await notifyMembers(ctx, {
          kind: HR_SHIFT_PUBLISHED_KIND,
          users,
          key: `hr_shift_published:${legalEntityId}:${weekStart}:${departmentId ?? 'all'}`,
          subject: null,
          legalEntityId: leId,
          detail: {},
          eventId: event.id,
          actor: null,
        });
      }
      return { sent };
    }

    if (event.type === HR_PAYSLIP_PUBLISHED_EVENT) {
      const parsed = zHrPayslipPublishedEventPayload.safeParse(event.payload);
      if (!parsed.success) return { sent: 0 };
      const { runId } = parsed.data;

      const { rows } = await sql<{ user_id: string; legal_entity_id: string }>`
        SELECT user_id, legal_entity_id
        FROM ludy_hr.notification_publish_recipients(
          'payslip_published'::text,
          ${runId}::uuid,
          NULL::uuid,
          NULL::date,
          NULL::uuid
        )
      `.execute(ctx.trx);
      if (rows.length === 0) return { sent: 0 };

      let sent = 0;
      for (const [legalEntityId, users] of groupByLegalEntity(rows)) {
        sent += await notifyMembers(ctx, {
          kind: HR_PAYSLIP_PUBLISHED_KIND,
          users,
          key: `hr_payslip_published:${runId}`,
          subject: { type: 'hr.payroll_run', id: runId },
          legalEntityId,
          detail: {},
          eventId: event.id,
          actor: null,
        });
      }
      return { sent };
    }

    return { sent: 0 };
  },
});

export const hrNotificationRemindersSweep = defineCommand({
  name: 'hr.notification.reminders_sweep',
  input: zHrNotificationRemindersSweepInput,
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  handler: async (
    ctx: CommandContext,
    input: HrNotificationRemindersSweepInput,
  ): Promise<HrNotificationRemindersSweepResult> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Only a system actor may run HR notification reminders sweep');
    }

    const evaluatedAt = input.atIso ? new Date(input.atIso) : ctx.now;
    const clock = resolveVnClock(evaluatedAt);
    const workweek: Workweek = input.workweek ?? 'mon_sat';

    if (clock.quietHours) {
      return zHrNotificationRemindersSweepResult.parse({
        evaluatedAt: clock.evaluatedAtIso,
        dateVn: clock.dateVn,
        quietHours: true,
        workday: false,
        candidates: 0,
        notified: 0,
        deduplicated: 0,
      });
    }

    const { rows: snapRows } = await sql<{ snap: HrNotificationRemindersSnapshot | null }>`
      SELECT ludy_hr.notification_reminders_snapshot(${clock.dateVn}::date) AS snap
    `.execute(ctx.trx);
    const snap = snapRows[0]?.snap ?? null;
    if (!snap) {
      return zHrNotificationRemindersSweepResult.parse({
        evaluatedAt: clock.evaluatedAtIso,
        dateVn: clock.dateVn,
        quietHours: false,
        workday: false,
        candidates: 0,
        notified: 0,
        deduplicated: 0,
      });
    }

    const roleByUserId = new Map<string, MemberRole>();
    const leScopeByUserId = new Map<string, readonly string[]>();
    for (const m of snap.members) {
      roleByUserId.set(m.user_id, m.role);
      leScopeByUserId.set(m.user_id, m.le_scope);
    }
    const inLeScope = (userId: string, legalEntityId: string): boolean => {
      const scope = leScopeByUserId.get(userId);
      if (!scope || scope.length === 0) return false;
      return scope.includes('*') || scope.includes(legalEntityId);
    };

    const holidayByLe = new Map<string, OrgHolidayOverrideEntry[]>();
    for (const h of snap.holidays) {
      const arr = holidayByLe.get(h.legal_entity_id) ?? [];
      arr.push({
        id: h.id,
        overrideDate: isoDate(h.override_date),
        kind: h.kind as 'holiday' | 'compensatory_workday',
        label: '',
        note: null,
      });
      holidayByLe.set(h.legal_entity_id, arr);
    }

    const shiftByEmployee = new Map<
      string,
      {
        startMinute: number;
        endMinute: number;
        graceLateMinutes: number;
        graceEarlyMinutes: number;
        crossesMidnight: boolean;
      }
    >();
    for (const s of snap.shiftAssignments) {
      if (!shiftByEmployee.has(s.employee_id)) {
        shiftByEmployee.set(s.employee_id, {
          startMinute: s.start_minute,
          endMinute: s.end_minute,
          graceLateMinutes: s.grace_late_minutes,
          graceEarlyMinutes: s.grace_early_minutes,
          crossesMidnight: s.crosses_midnight,
        });
      }
    }

    const attendanceByEmployee = new Map<
      string,
      { checkedInAt: Date | string | null; checkedOutAt: Date | string | null; status: string }
    >();
    for (const a of snap.attendanceLogs) {
      attendanceByEmployee.set(a.employee_id, {
        checkedInAt: a.checked_in_at,
        checkedOutAt: a.checked_out_at,
        status: a.status,
      });
    }
    const onApprovedLeave = new Set(snap.approvedLeaves.map((l) => l.employee_id));

    const eligibleEmployees = snap.employees.filter((emp) => {
      const endedOn = emp.ended_on ? isoDate(emp.ended_on) : null;
      const role = roleByUserId.get(emp.user_id);
      return (
        emp.status === 'active' &&
        (!endedOn || endedOn >= clock.dateVn) &&
        (role === 'owner' || role === 'admin' || role === 'member') &&
        inLeScope(emp.user_id, emp.legal_entity_id)
      );
    });

    const includeVietnamDefaults = await orgIncludeVietnamHolidays(ctx.trx, ctx.orgId);
    let anyWorkday = isEffectiveWorkday(clock.dateVn, undefined, workweek, includeVietnamDefaults);
    if (eligibleEmployees.length > 0) {
      anyWorkday = eligibleEmployees.some((emp) => {
        const overrides = holidayByLe.get(emp.legal_entity_id);
        if (isEffectiveHoliday(clock.dateVn, overrides, includeVietnamDefaults)) return false;
        return shiftByEmployee.has(emp.id) || isEffectiveWorkday(clock.dateVn, overrides, workweek, includeVietnamDefaults);
      });
    } else if (snap.holidays.length > 0) {
      const firstLeOverrides = holidayByLe.values().next().value;
      anyWorkday = isEffectiveWorkday(clock.dateVn, firstLeOverrides, workweek, includeVietnamDefaults);
    }

    const plannedGroups = new Map<string, { legalEntityId: string; phase: 'in' | 'out'; dedupeKey: string; users: Set<string> }>();
    const candidatePairs: Array<{ userId: string; dedupeKey: string }> = [];

    for (const emp of eligibleEmployees) {
      const overrides = holidayByLe.get(emp.legal_entity_id);
      if (isEffectiveHoliday(clock.dateVn, overrides, includeVietnamDefaults)) continue;
      const shift = shiftByEmployee.get(emp.id);
      if (!shift && !isEffectiveWorkday(clock.dateVn, overrides, workweek, includeVietnamDefaults)) continue;
      if (onApprovedLeave.has(emp.id)) continue;

      const inThreshold = shift
        ? Math.min(20 * 60, Math.max(7 * 60, shift.startMinute + Math.max(shift.graceLateMinutes, 15)))
        : DEFAULT_CHECKIN_REMINDER_MINUTE_VN;
      const outThreshold = shift
        ? shift.crossesMidnight
          ? 23 * 60 + 59
          : Math.min(20 * 60 + 59, Math.max(8 * 60, shift.endMinute + Math.max(shift.graceEarlyMinutes, 15)))
        : DEFAULT_CHECKOUT_REMINDER_MINUTE_VN;

      const log = attendanceByEmployee.get(emp.id);
      let phase: 'in' | 'out' | null = null;
      if (!log || (log.checkedInAt === null && log.checkedOutAt === null)) {
        if (clock.minuteOfDayVn >= inThreshold) phase = 'in';
      } else if (
        (log.checkedInAt !== null && log.checkedOutAt === null) ||
        log.status === 'missing_checkout'
      ) {
        if (clock.minuteOfDayVn >= outThreshold) phase = 'out';
      }
      if (!phase) continue;

      const dedupeKey = `hr_att_reminder:${clock.dateVn}:${phase}`;
      const groupKey = `${emp.legal_entity_id}:${phase}`;
      let group = plannedGroups.get(groupKey);
      if (!group) {
        group = { legalEntityId: emp.legal_entity_id, phase, dedupeKey, users: new Set<string>() };
        plannedGroups.set(groupKey, group);
      }
      if (!group.users.has(emp.user_id)) {
        group.users.add(emp.user_id);
        candidatePairs.push({ userId: emp.user_id, dedupeKey });
      }
    }

    const candidates = candidatePairs.length;
    if (candidates === 0) {
      return zHrNotificationRemindersSweepResult.parse({
        evaluatedAt: clock.evaluatedAtIso,
        dateVn: clock.dateVn,
        quietHours: false,
        workday: anyWorkday,
        candidates: 0,
        notified: 0,
        deduplicated: 0,
      });
    }

    // Check which candidate users already received today's reminder or muted hr.attendance_reminder
    // before emitting an outbox event so repeated sweeps write zero redundant outbox rows.
    const candidateUserIds = [...new Set(candidatePairs.map((c) => c.userId))];
    const dedupeKeys = [...new Set(candidatePairs.map((c) => c.dedupeKey))];
    const { rows: existingRows } = await sql<{ user_id: string; dedupe_key: string }>`
      SELECT user_id, dedupe_key
      FROM ludy_kernel.notification
      WHERE org_id = ${ctx.orgId}::uuid
        AND user_id = ANY(${candidateUserIds}::uuid[])
        AND dedupe_key = ANY(${dedupeKeys}::text[])
    `.execute(ctx.trx);
    const { rows: mutedRows } = await sql<{ user_id: string }>`
      SELECT user_id
      FROM ludy_kernel.notification_mute
      WHERE org_id = ${ctx.orgId}::uuid
        AND user_id = ANY(${candidateUserIds}::uuid[])
        AND kind = ${HR_ATTENDANCE_REMINDER_KIND}
    `.execute(ctx.trx);

    const existingSet = new Set(existingRows.map((r) => `${r.user_id}:${r.dedupe_key}`));
    const mutedSet = new Set(mutedRows.map((r) => r.user_id));

    let hasFreshUnmuted = false;
    for (const pair of candidatePairs) {
      if (!mutedSet.has(pair.userId) && !existingSet.has(`${pair.userId}:${pair.dedupeKey}`)) {
        hasFreshUnmuted = true;
        break;
      }
    }

    let notified = 0;
    if (hasFreshUnmuted) {
      // String literal event name keeps job-egress AST resolution compatible with base invariant suite.
      const eventId = await ctx.emit('hr.attendance.reminder_due', { dateVn: clock.dateVn });
      for (const group of plannedGroups.values()) {
        const freshUsers = [...group.users].filter(
          (uid) => !mutedSet.has(uid) && !existingSet.has(`${uid}:${group.dedupeKey}`),
        );
        if (freshUsers.length === 0) continue;
        notified += await notifyMembers(ctx, {
          kind: HR_ATTENDANCE_REMINDER_KIND,
          users: freshUsers,
          key: group.dedupeKey,
          subject: null,
          legalEntityId: group.legalEntityId,
          detail: {},
          eventId,
          actor: null,
        });
      }
    }

    const deduplicated = Math.max(0, candidates - notified);
    ctx.audit({
      dateVn: clock.dateVn,
      workday: anyWorkday,
      candidates,
      notified,
      deduplicated,
      source: 'worker_sweep',
    });

    return zHrNotificationRemindersSweepResult.parse({
      evaluatedAt: clock.evaluatedAtIso,
      dateVn: clock.dateVn,
      quietHours: false,
      workday: anyWorkday,
      candidates,
      notified,
      deduplicated,
    });
  },
});

interface CertificateRenewalSnapshot {
  org: {
    localization_pack: 'vn' | 'global';
    country_code: string | null;
  };
  members: ReadonlyArray<{ user_id: string; role: MemberRole; le_scope: readonly string[] }>;
  dueCertificates: ReadonlyArray<{
    legal_entity_id: string;
    employee_user_id: string | null;
    expires_on: string | Date;
    renewal_reminder_days: number;
    is_mandatory: boolean;
  }>;
}

// Stage 47 S47-1 (#13210): Strictly content-free, PDPL-safe certificate/training renewal reminder sweep.
// Zero employee names, zero certificate titles, zero certificate numbers, and zero file references enter
// notification rows. Deduplicates per org-local day (Global timezone parity) and legal entity / user.
export const hrCertificateRenewalRemindersSweep = defineCommand({
  name: 'hr.certificates.renewal_reminders_sweep',
  input: zHrCertificateRenewalSweepInput,
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  handler: async (
    ctx: CommandContext,
    input: HrCertificateRenewalSweepInput,
  ): Promise<HrCertificateRenewalSweepResult> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Only a system actor may run HR certificate renewal reminders sweep',
      );
    }

    const evaluatedAt = input.atIso ? new Date(input.atIso) : ctx.now;
    const utcDate = input.asOfDate ?? evaluatedAt.toISOString().slice(0, 10);

    const { rows: snapRows } = await sql<{ snap: CertificateRenewalSnapshot | null }>`
      SELECT ludy_hr.certificate_renewal_snapshot(${utcDate}::date) AS snap
    `.execute(ctx.trx);
    const snap = snapRows[0]?.snap ?? null;
    if (!snap) {
      return zHrCertificateRenewalSweepResult.parse({
        evaluatedAt: evaluatedAt.toISOString(),
        asOfDate: utcDate,
        orgTimezone: 'UTC',
        dueCertificates: 0,
        candidates: 0,
        notified: 0,
        deduplicated: 0,
      });
    }

    const localizationPack: 'vn' | 'global' =
      snap.org.localization_pack === 'global' ? 'global' : 'vn';
    const orgTimezone = resolveOrgTimezone({
      localizationPack,
      countryCode: snap.org.country_code,
    });
    const asOfDate = input.asOfDate ?? localDateInTimeZone(evaluatedAt, orgTimezone);
    const asOfCal = parseIsoCalendarDate(asOfDate);
    if (asOfCal === null) {
      return zHrCertificateRenewalSweepResult.parse({
        evaluatedAt: evaluatedAt.toISOString(),
        asOfDate,
        orgTimezone,
        dueCertificates: 0,
        candidates: 0,
        notified: 0,
        deduplicated: 0,
      });
    }

    const roleByUserId = new Map<string, MemberRole>();
    const leScopeByUserId = new Map<string, readonly string[]>();
    for (const m of snap.members) {
      roleByUserId.set(m.user_id, m.role);
      leScopeByUserId.set(m.user_id, m.le_scope);
    }
    const inLeScope = (userId: string, legalEntityId: string): boolean => {
      const scope = leScopeByUserId.get(userId);
      if (!scope || scope.length === 0) return false;
      return scope.includes('*') || scope.includes(legalEntityId);
    };

    const plannedGroups = new Map<
      string,
      { legalEntityId: string; dedupeKey: string; users: Set<string> }
    >();
    const candidatePairs: Array<{ userId: string; dedupeKey: string }> = [];
    const seenPairs = new Set<string>();
    const addCandidate = (legalEntityId: string, dedupeKey: string, userId: string) => {
      const pairKey = `${userId}:${dedupeKey}`;
      if (seenPairs.has(pairKey)) return;
      seenPairs.add(pairKey);
      candidatePairs.push({ userId, dedupeKey });
      const groupKey = `${legalEntityId}:${dedupeKey}`;
      let group = plannedGroups.get(groupKey);
      if (!group) {
        group = { legalEntityId, dedupeKey, users: new Set<string>() };
        plannedGroups.set(groupKey, group);
      }
      group.users.add(userId);
    };

    let dueCertificates = 0;
    for (const cert of snap.dueCertificates) {
      const expiresIso = isoDate(cert.expires_on);
      const expCal = parseIsoCalendarDate(expiresIso);
      if (expCal === null) continue;
      const daysRemaining = diffCalendarDays(asOfCal, expCal);
      if (daysRemaining > cert.renewal_reminder_days) continue;
      dueCertificates += 1;

      const mgrKey = `hr_cert_renewal_mgr:${cert.legal_entity_id}:${asOfDate}`;
      for (const m of snap.members) {
        if ((m.role === 'owner' || m.role === 'admin') && inLeScope(m.user_id, cert.legal_entity_id)) {
          addCandidate(cert.legal_entity_id, mgrKey, m.user_id);
        }
      }
      if (
        cert.employee_user_id &&
        roleByUserId.has(cert.employee_user_id) &&
        inLeScope(cert.employee_user_id, cert.legal_entity_id)
      ) {
        addCandidate(cert.legal_entity_id, `hr_cert_renewal_self:${asOfDate}`, cert.employee_user_id);
      }
    }

    const candidates = candidatePairs.length;
    if (candidates === 0) {
      return zHrCertificateRenewalSweepResult.parse({
        evaluatedAt: evaluatedAt.toISOString(),
        asOfDate,
        orgTimezone,
        dueCertificates,
        candidates: 0,
        notified: 0,
        deduplicated: 0,
      });
    }

    const candidateUserIds = [...new Set(candidatePairs.map((c) => c.userId))];
    const dedupeKeys = [...new Set(candidatePairs.map((c) => c.dedupeKey))];
    const { rows: existingRows } = await sql<{ user_id: string; dedupe_key: string }>`
      SELECT user_id, dedupe_key
      FROM ludy_kernel.notification
      WHERE org_id = ${ctx.orgId}::uuid
        AND user_id = ANY(${candidateUserIds}::uuid[])
        AND dedupe_key = ANY(${dedupeKeys}::text[])
    `.execute(ctx.trx);
    const { rows: mutedRows } = await sql<{ user_id: string }>`
      SELECT user_id
      FROM ludy_kernel.notification_mute
      WHERE org_id = ${ctx.orgId}::uuid
        AND user_id = ANY(${candidateUserIds}::uuid[])
        AND kind = ${HR_CERTIFICATE_RENEWAL_DUE_KIND}
    `.execute(ctx.trx);

    const existingSet = new Set(existingRows.map((r) => `${r.user_id}:${r.dedupe_key}`));
    const mutedSet = new Set(mutedRows.map((r) => r.user_id));

    let notified = 0;
    for (const group of plannedGroups.values()) {
      const freshUsers = [...group.users].filter(
        (uid) => !mutedSet.has(uid) && !existingSet.has(`${uid}:${group.dedupeKey}`),
      );
      if (freshUsers.length === 0) continue;
      notified += await notifyMembers(ctx, {
        kind: HR_CERTIFICATE_RENEWAL_DUE_KIND,
        users: freshUsers,
        key: group.dedupeKey,
        subject: null,
        legalEntityId: group.legalEntityId,
        detail: {},
        actor: null,
      });
    }

    const deduplicated = Math.max(0, candidates - notified);
    ctx.audit({
      asOfDate,
      orgTimezone,
      dueCertificates,
      candidates,
      notified,
      deduplicated,
      source: 'worker_sweep',
    });

    return zHrCertificateRenewalSweepResult.parse({
      evaluatedAt: evaluatedAt.toISOString(),
      asOfDate,
      orgTimezone,
      dueCertificates,
      candidates,
      notified,
      deduplicated,
    });
  },
});

export const hrNotificationCommands = [
  hrNotificationDispatch,
  hrNotificationRemindersSweep,
  hrCertificateRenewalRemindersSweep,
] as const;
