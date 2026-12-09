// SPDX-License-Identifier: AGPL-3.0-only
// Stage 15B (S15-2, #7127): Deterministic VN (+07:00) missing-punch attendance reminders and
// L1/HR pending approval digests over the Stage 15 unified HR chat notification queue (0 AI tokens).
import type { MemberRole } from '@ludy/db';
import {
  buildHrDeepLinkPath,
  HR_CHAT_QUIET_END_HOUR_VN,
  HR_CHAT_QUIET_START_HOUR_VN,
  isEffectiveHoliday,
  isEffectiveWorkday,
  tableWrite,
  validateHrChatSummaryMeta,
  zHrChatRemindersResult,
  zHrChatRemindersTrigger,
  type HrChatRemindersResult,
  type HrChatRemindersTrigger,
  type OrgHolidayOverrideEntry,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import { userOf } from './employees.ts';
import { hrManifest } from './manifest.ts';
import { isoDate } from './payroll-dates.ts';
import { VN_OFFSET_MS } from './shifts.ts';

type Trx = QueryContext['trx'];
type Workweek = 'mon_fri' | 'mon_sat' | 'all_days';

const ADMINS: readonly MemberRole[] = ['owner', 'admin'];
const DEFAULT_CHECKIN_REMINDER_MINUTE_VN = 9 * 60;
const DEFAULT_CHECKOUT_REMINDER_MINUTE_VN = 17 * 60 + 30;
const EMPLOYEE_BATCH_LIMIT = 2000;
const APPROVAL_SOURCE_LIMIT = 500;

interface VnClockSnapshot {
  evaluatedAtIso: string;
  dateVn: string;
  minuteOfDayVn: number;
  quietHours: boolean;
}

interface PlannedDelivery {
  channelId: string;
  recipientUserId: string | null;
  kind: 'attendance_reminder' | 'approval_digest';
  dedupeKey: string;
  deepLinkPath: string;
  summaryMeta: Record<string, string | number | null>;
}

interface ActiveEmployeeRow {
  id: string;
  legal_entity_id: string;
  department_id: string | null;
  user_id: string | null;
  display_name: string;
  status: string;
  ended_on: string | Date | null;
}

function resolveVnClock(now: Date): VnClockSnapshot {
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

function buildSafeAttendanceMeta(args: {
  dateVn: string;
  phase: 'in' | 'out';
  employeeName: string;
}): Record<string, string | number | null> {
  const title =
    args.phase === 'in'
      ? 'Ludy HR: Bạn chưa chấm công vào ca hôm nay'
      : 'Ludy HR: Bạn chưa chấm công ra ca hôm nay';
  const withName = validateHrChatSummaryMeta({
    event: 'attendance_reminder',
    date: args.dateVn,
    kind: args.phase,
    title,
    employee_name: args.employeeName,
  });
  if (withName.ok) return withName.value;
  const fallback = validateHrChatSummaryMeta({
    event: 'attendance_reminder',
    date: args.dateVn,
    kind: args.phase,
    title,
  });
  return fallback.ok ? fallback.value : { event: 'attendance_reminder', date: args.dateVn, title };
}

function buildSafeApprovalDigestMeta(args: {
  dateVn: string;
  count: number;
}): Record<string, string | number | null> {
  const boundedCount = Math.min(Math.max(1, args.count), 10_000);
  const title = `Ludy HR: Bạn có ${boundedCount} đơn nhân sự chờ duyệt`;
  const validated = validateHrChatSummaryMeta({
    event: 'approval_digest',
    count: boundedCount,
    date: args.dateVn,
    title,
  });
  return validated.ok
    ? validated.value
    : { event: 'approval_digest', count: boundedCount, date: args.dateVn, title };
}

async function evaluateRemindersPlan(
  trx: Trx,
  orgId: string,
  input: HrChatRemindersTrigger,
  fallbackNow: Date,
): Promise<{
  clock: VnClockSnapshot;
  workday: boolean;
  planned: PlannedDelivery[];
  attendanceCandidates: number;
  approvalDigestCandidates: number;
  skippedNoChannel: number;
}> {
  const evaluatedAt = input.atIso ? new Date(input.atIso) : fallbackNow;
  const clock = resolveVnClock(evaluatedAt);
  const workweek: Workweek = input.workweek ?? 'mon_sat';

  const [tenantRow, memberRows, channelRows, linkRows, employeeRows, holidayRows] = await Promise.all([
    trx
      .selectFrom('ludy_kernel.tenant')
      .select('slug')
      .where('org_id', '=', orgId)
      .executeTakeFirst(),
    trx
      .selectFrom('ludy_kernel.tenant_member')
      .select(['user_id', 'role'])
      .where('org_id', '=', orgId)
      .execute(),
    trx
      .selectFrom('ludy_hr.chat_channel')
      .select(['id', 'kind', 'enabled', 'saved_by', 'created_at'])
      .where('org_id', '=', orgId)
      .where('enabled', '=', true)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute(),
    trx
      .selectFrom('ludy_hr.member_chat_link')
      .select(['id', 'user_id', 'channel_id', 'consent_given_at', 'revoked_at', 'created_at'])
      .where('org_id', '=', orgId)
      .where('kind', 'in', ['telegram', 'zalo_oa'])
      .where('revoked_at', 'is', null)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .execute(),
    trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'legal_entity_id', 'department_id', 'user_id', 'display_name', 'status', 'ended_on'])
      .where('org_id', '=', orgId)
      .where('erased_at', 'is', null)
      .limit(EMPLOYEE_BATCH_LIMIT)
      .execute(),
    trx
      .selectFrom('ludy_hr.org_holiday_override')
      .select(['id', 'legal_entity_id', 'override_date', 'kind', 'label', 'note'])
      .where('org_id', '=', orgId)
      .where('override_date', '=', clock.dateVn)
      .execute(),
  ]);

  const roleByUserId = new Map<string, MemberRole>();
  const adminUserIds: string[] = [];
  for (const m of memberRows) {
    roleByUserId.set(m.user_id, m.role);
    if (m.role === 'owner' || m.role === 'admin') {
      adminUserIds.push(m.user_id);
    }
  }
  const soleOwner = adminUserIds.length === 1 && roleByUserId.get(adminUserIds[0]!) === 'owner';

  const standingChannels = channelRows.filter((c) => {
    const saverRole = roleByUserId.get(c.saved_by);
    return saverRole === 'owner' || saverRole === 'admin';
  });
  const standingPersonalIds = new Set(
    standingChannels.filter((c) => c.kind === 'telegram' || c.kind === 'zalo_oa').map((c) => c.id),
  );
  const orgDigestChannel =
    standingChannels.find((c) => c.kind === 'slack') ??
    standingChannels.find((c) => c.kind === 'telegram') ??
    null;

  const personalTelegramByUser = new Map<string, string>();
  for (const link of linkRows) {
    if (!link.consent_given_at || link.revoked_at !== null) continue;
    if (!standingPersonalIds.has(link.channel_id)) continue;
    if (!personalTelegramByUser.has(link.user_id)) {
      personalTelegramByUser.set(link.user_id, link.channel_id);
    }
  }

  const holidayByLe = new Map<string, OrgHolidayOverrideEntry[]>();
  for (const h of holidayRows) {
    const arr = holidayByLe.get(h.legal_entity_id) ?? [];
    arr.push({
      id: h.id,
      overrideDate: isoDate(h.override_date),
      kind: h.kind as 'holiday' | 'compensatory_workday',
      label: h.label,
      note: h.note,
    });
    holidayByLe.set(h.legal_entity_id, arr);
  }

  const nonErasedEmpIds = new Set<string>();
  const empByUserId = new Map<string, ActiveEmployeeRow>();
  const activeLinkedEmployees: ActiveEmployeeRow[] = [];
  for (const emp of employeeRows) {
    nonErasedEmpIds.add(emp.id);
    if (emp.user_id) {
      empByUserId.set(emp.user_id, emp);
    }
    const endedOn = emp.ended_on ? isoDate(emp.ended_on) : null;
    if (
      emp.status === 'active' &&
      (!endedOn || endedOn >= clock.dateVn) &&
      emp.user_id &&
      roleByUserId.has(emp.user_id)
    ) {
      activeLinkedEmployees.push(emp);
    }
  }

  const [shiftAssignments, attendanceLogs, approvedLeaves] = await Promise.all([
    trx
      .selectFrom('ludy_hr.shift_assignment as sa')
      .innerJoin('ludy_hr.shift_template as st', (j) =>
        j.onRef('st.org_id', '=', 'sa.org_id').onRef('st.id', '=', 'sa.shift_template_id'),
      )
      .select([
        'sa.employee_id',
        'st.start_minute',
        'st.end_minute',
        'st.grace_late_minutes',
        'st.grace_early_minutes',
        'st.crosses_midnight',
      ])
      .where('sa.org_id', '=', orgId)
      .where('sa.work_date', '=', clock.dateVn)
      .where('st.archived_at', 'is', null)
      .execute(),
    trx
      .selectFrom('ludy_hr.attendance_log')
      .select(['employee_id', 'checked_in_at', 'checked_out_at', 'status'])
      .where('org_id', '=', orgId)
      .where('work_date', '=', clock.dateVn)
      .execute(),
    trx
      .selectFrom('ludy_hr.leave_request')
      .select(['employee_id'])
      .where('org_id', '=', orgId)
      .where('status', '=', 'approved')
      .where('start_on', '<=', clock.dateVn)
      .where('end_on', '>=', clock.dateVn)
      .execute(),
  ]);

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
  for (const s of shiftAssignments) {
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
    { checkedInAt: Date | null; checkedOutAt: Date | null; status: string }
  >();
  for (const a of attendanceLogs) {
    attendanceByEmployee.set(a.employee_id, {
      checkedInAt: a.checked_in_at,
      checkedOutAt: a.checked_out_at,
      status: a.status,
    });
  }
  const onApprovedLeave = new Set(approvedLeaves.map((l) => l.employee_id));

  let anyWorkday = isEffectiveWorkday(clock.dateVn, undefined, workweek);
  if (activeLinkedEmployees.length > 0) {
    anyWorkday = activeLinkedEmployees.some((emp) => {
      const overrides = holidayByLe.get(emp.legal_entity_id);
      if (isEffectiveHoliday(clock.dateVn, overrides)) return false;
      return shiftByEmployee.has(emp.id) || isEffectiveWorkday(clock.dateVn, overrides, workweek);
    });
  } else if (holidayRows.length > 0) {
    const firstLeOverrides = holidayByLe.values().next().value;
    anyWorkday = isEffectiveWorkday(clock.dateVn, firstLeOverrides, workweek);
  }

  if (clock.quietHours) {
    return {
      clock,
      workday: anyWorkday,
      planned: [],
      attendanceCandidates: 0,
      approvalDigestCandidates: 0,
      skippedNoChannel: 0,
    };
  }

  const orgSlug = tenantRow?.slug ?? null;
  const attDeepLink = buildHrDeepLinkPath(orgSlug, '/hr/my?tab=checkin');
  const apprDeepLink = buildHrDeepLinkPath(orgSlug, '/hr/attendance?tab=approvals');
  if (!attDeepLink || !apprDeepLink) {
    throw new DomainError('HR_CHAT_DEEP_LINK_INVALID', 422, 'Đường dẫn thông báo HR không hợp lệ');
  }

  const planned: PlannedDelivery[] = [];
  let attendanceCandidates = 0;
  let approvalDigestCandidates = 0;
  let skippedNoChannel = 0;

  // 1. Missing-punch attendance reminders (workdays only, non-leave, non-holiday, active consented Telegram link).
  for (const emp of activeLinkedEmployees) {
    const overrides = holidayByLe.get(emp.legal_entity_id);
    if (isEffectiveHoliday(clock.dateVn, overrides)) continue;
    const shift = shiftByEmployee.get(emp.id);
    if (!shift && !isEffectiveWorkday(clock.dateVn, overrides, workweek)) continue;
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
      if (clock.minuteOfDayVn >= inThreshold) {
        phase = 'in';
      }
    } else if (
      (log.checkedInAt !== null && log.checkedOutAt === null) ||
      log.status === 'missing_checkout'
    ) {
      if (clock.minuteOfDayVn >= outThreshold) {
        phase = 'out';
      }
    }

    if (!phase) continue;

    const channelId = personalTelegramByUser.get(emp.user_id!);
    if (!channelId) {
      // Only opted-in consented employees receive attendance punch reminders; track absent channel/link silently.
      continue;
    }

    attendanceCandidates += 1;
    planned.push({
      channelId,
      recipientUserId: emp.user_id!,
      kind: 'attendance_reminder',
      dedupeKey: `att:${clock.dateVn}:${emp.id}:${phase}`,
      deepLinkPath: attDeepLink,
      summaryMeta: buildSafeAttendanceMeta({
        dateVn: clock.dateVn,
        phase,
        employeeName: emp.display_name,
      }),
    });
  }

  // 2. L1 / Delegated / HR Admin pending operational approval digest.
  const [
    departments,
    delegations,
    leavePending,
    otPending,
    corrPending,
    swapPending,
    tripPending,
    profilePending,
    letterPending,
  ] = await Promise.all([
    trx
      .selectFrom('ludy_hr.department')
      .select(['id', 'manager_user_id'])
      .where('org_id', '=', orgId)
      .where('archived_at', 'is', null)
      .execute(),
    trx
      .selectFrom('ludy_hr.approval_delegation')
      .select(['delegator_user_id', 'delegate_user_id'])
      .where('org_id', '=', orgId)
      .where('status', '=', 'active')
      .where('scope', '=', 'hr_operational')
      .where('starts_on', '<=', clock.dateVn)
      .where('ends_on', '>=', clock.dateVn)
      .execute(),
    trx
      .selectFrom('ludy_hr.leave_request')
      .select(['id', 'employee_id', 'department_id', 'status'])
      .where('org_id', '=', orgId)
      .where('status', 'in', ['pending_l1', 'pending_final'])
      .limit(APPROVAL_SOURCE_LIMIT)
      .execute(),
    trx
      .selectFrom('ludy_hr.overtime_request')
      .select(['id', 'employee_id', 'department_id', 'status'])
      .where('org_id', '=', orgId)
      .where('status', 'in', ['pending_l1', 'pending_final'])
      .limit(APPROVAL_SOURCE_LIMIT)
      .execute(),
    trx
      .selectFrom('ludy_hr.attendance_correction_request')
      .select(['id', 'employee_id', 'department_id', 'status'])
      .where('org_id', '=', orgId)
      .where('status', 'in', ['pending', 'pending_l1', 'pending_final'])
      .limit(APPROVAL_SOURCE_LIMIT)
      .execute(),
    trx
      .selectFrom('ludy_hr.shift_swap_request')
      .select(['id', 'requester_employee_id', 'target_employee_id', 'department_id', 'status'])
      .where('org_id', '=', orgId)
      .where('status', '=', 'pending')
      .limit(APPROVAL_SOURCE_LIMIT)
      .execute(),
    trx
      .selectFrom('ludy_hr.business_trip_request')
      .select(['id', 'employee_id', 'department_id', 'status'])
      .where('org_id', '=', orgId)
      .where('status', 'in', ['pending_l1', 'pending_final'])
      .limit(APPROVAL_SOURCE_LIMIT)
      .execute(),
    trx
      .selectFrom('ludy_hr.employee_profile_change_request')
      .select(['id', 'employee_id'])
      .where('org_id', '=', orgId)
      .where('status', '=', 'pending')
      .limit(APPROVAL_SOURCE_LIMIT)
      .execute(),
    trx
      .selectFrom('ludy_hr.employment_letter_request')
      .select(['id', 'employee_id'])
      .where('org_id', '=', orgId)
      .where('status', '=', 'pending')
      .limit(APPROVAL_SOURCE_LIMIT)
      .execute(),
  ]);

  const delegatesByDelegator = new Map<string, Set<string>>();
  for (const d of delegations) {
    if (!roleByUserId.has(d.delegate_user_id) || roleByUserId.get(d.delegate_user_id) === 'viewer') {
      continue;
    }
    const set = delegatesByDelegator.get(d.delegator_user_id) ?? new Set<string>();
    set.add(d.delegate_user_id);
    delegatesByDelegator.set(d.delegator_user_id, set);
  }

  const l1UsersByDept = new Map<string, Set<string>>();
  for (const dept of departments) {
    if (!dept.manager_user_id) continue;
    const users = new Set<string>();
    const mgrRole = roleByUserId.get(dept.manager_user_id);
    if (mgrRole && mgrRole !== 'viewer') {
      users.add(dept.manager_user_id);
    }
    for (const delId of delegatesByDelegator.get(dept.manager_user_id) ?? []) {
      users.add(delId);
    }
    if (users.size > 0) {
      l1UsersByDept.set(dept.id, users);
    }
  }

  const pendingItemsByApprover = new Map<string, Set<string>>();
  const recordPendingFor = (approverUserId: string, itemKey: string, blockedEmpIds: readonly string[]) => {
    if (!soleOwner) {
      const approverEmp = empByUserId.get(approverUserId);
      if (approverEmp && blockedEmpIds.includes(approverEmp.id)) return;
    }
    const items = pendingItemsByApprover.get(approverUserId) ?? new Set<string>();
    items.add(itemKey);
    pendingItemsByApprover.set(approverUserId, items);
  };

  const distributeItem = (args: {
    key: string;
    blockedEmpIds: readonly string[];
    departmentId: string | null;
    isL1: boolean;
  }) => {
    for (const adminId of adminUserIds) {
      recordPendingFor(adminId, args.key, args.blockedEmpIds);
    }
    if (args.isL1 && args.departmentId) {
      for (const l1UserId of l1UsersByDept.get(args.departmentId) ?? []) {
        recordPendingFor(l1UserId, args.key, args.blockedEmpIds);
      }
    }
  };

  for (const r of leavePending) {
    if (!nonErasedEmpIds.has(r.employee_id)) continue;
    distributeItem({
      key: `leave:${r.id}`,
      blockedEmpIds: [r.employee_id],
      departmentId: r.department_id,
      isL1: r.status === 'pending_l1',
    });
  }
  for (const r of otPending) {
    if (!nonErasedEmpIds.has(r.employee_id)) continue;
    distributeItem({
      key: `ot:${r.id}`,
      blockedEmpIds: [r.employee_id],
      departmentId: r.department_id,
      isL1: r.status === 'pending_l1',
    });
  }
  for (const r of corrPending) {
    if (!nonErasedEmpIds.has(r.employee_id)) continue;
    distributeItem({
      key: `corr:${r.id}`,
      blockedEmpIds: [r.employee_id],
      departmentId: r.department_id,
      isL1: r.status === 'pending' || r.status === 'pending_l1',
    });
  }
  for (const r of swapPending) {
    if (!nonErasedEmpIds.has(r.requester_employee_id) || !nonErasedEmpIds.has(r.target_employee_id)) continue;
    distributeItem({
      key: `swap:${r.id}`,
      blockedEmpIds: [r.requester_employee_id, r.target_employee_id],
      departmentId: r.department_id,
      isL1: true,
    });
  }
  for (const r of tripPending) {
    if (!nonErasedEmpIds.has(r.employee_id)) continue;
    distributeItem({
      key: `trip:${r.id}`,
      blockedEmpIds: [r.employee_id],
      departmentId: r.department_id,
      isL1: r.status === 'pending_l1',
    });
  }
  for (const r of profilePending) {
    if (!nonErasedEmpIds.has(r.employee_id)) continue;
    distributeItem({
      key: `profile:${r.id}`,
      blockedEmpIds: [r.employee_id],
      departmentId: null,
      isL1: false,
    });
  }
  for (const r of letterPending) {
    if (!nonErasedEmpIds.has(r.employee_id)) continue;
    distributeItem({
      key: `letter:${r.id}`,
      blockedEmpIds: [r.employee_id],
      departmentId: null,
      isL1: false,
    });
  }

  let orgDigestQueued = false;
  for (const [userId, items] of pendingItemsByApprover.entries()) {
    const count = items.size;
    if (count === 0) continue;

    const personalChannelId = personalTelegramByUser.get(userId);
    if (personalChannelId) {
      approvalDigestCandidates += 1;
      planned.push({
        channelId: personalChannelId,
        recipientUserId: userId,
        kind: 'approval_digest',
        dedupeKey: `appr:${clock.dateVn}:${userId}`,
        deepLinkPath: apprDeepLink,
        summaryMeta: buildSafeApprovalDigestMeta({ dateVn: clock.dateVn, count }),
      });
      continue;
    }

    const role = roleByUserId.get(userId);
    const isAdmin = role === 'owner' || role === 'admin';
    if (isAdmin && orgDigestChannel && !orgDigestQueued) {
      orgDigestQueued = true;
      approvalDigestCandidates += 1;
      planned.push({
        channelId: orgDigestChannel.id,
        recipientUserId: null,
        kind: 'approval_digest',
        dedupeKey: `appr:${clock.dateVn}:${userId}`,
        deepLinkPath: apprDeepLink,
        summaryMeta: buildSafeApprovalDigestMeta({ dateVn: clock.dateVn, count }),
      });
      continue;
    }

    if (!isAdmin) {
      skippedNoChannel += 1;
    }
  }

  return {
    clock,
    workday: anyWorkday,
    planned,
    attendanceCandidates,
    approvalDigestCandidates,
    skippedNoChannel,
  };
}

const hrChatRemindersPreview = defineQuery({
  name: 'hr.chat.reminders_preview',
  input: zHrChatRemindersTrigger,
  access: ADMINS,
  handler: async (ctx: QueryContext, input: HrChatRemindersTrigger): Promise<HrChatRemindersResult> => {
    userOf(ctx.actor);
    const plan = await evaluateRemindersPlan(ctx.trx, ctx.orgId, input, new Date());
    let deduplicated = 0;
    if (plan.planned.length > 0) {
      const existing = await ctx.trx
        .selectFrom('ludy_hr.chat_delivery')
        .select('dedupe_key')
        .where('org_id', '=', ctx.orgId)
        .where(
          'dedupe_key',
          'in',
          plan.planned.map((p) => p.dedupeKey),
        )
        .execute();
      deduplicated = existing.length;
    }
    return zHrChatRemindersResult.parse({
      dryRun: true,
      evaluatedAt: plan.clock.evaluatedAtIso,
      dateVn: plan.clock.dateVn,
      quietHours: plan.clock.quietHours,
      workday: plan.workday,
      attendanceCandidates: plan.attendanceCandidates,
      attendanceQueued: 0,
      approvalDigestCandidates: plan.approvalDigestCandidates,
      approvalDigestQueued: 0,
      deduplicated,
      skippedNoChannel: plan.skippedNoChannel,
    });
  },
});

const hrChatRemindersRun = defineCommand({
  name: 'hr.chat.reminders_run',
  input: zHrChatRemindersTrigger,
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'chat_delivery', [
      'org_id',
      'channel_id',
      'recipient_user_id',
      'kind',
      'dedupe_key',
      'deep_link_path',
      'summary_meta',
      'status',
    ]),
  ],
  handler: async (ctx: CommandContext, input: HrChatRemindersTrigger): Promise<HrChatRemindersResult> => {
    userOf(ctx.actor);
    const plan = await evaluateRemindersPlan(ctx.trx, ctx.orgId, input, ctx.now);
    let attendanceQueued = 0;
    let approvalDigestQueued = 0;
    let deduplicated = 0;

    for (const item of plan.planned) {
      const inserted = await ctx.trx
        .insertInto('ludy_hr.chat_delivery')
        .values({
          org_id: ctx.orgId,
          channel_id: item.channelId,
          recipient_user_id: item.recipientUserId,
          kind: item.kind,
          dedupe_key: item.dedupeKey,
          deep_link_path: item.deepLinkPath,
          summary_meta: JSON.stringify(item.summaryMeta),
          status: 'queued',
        })
        .onConflict((oc) => oc.constraint('chat_delivery_dedupe_uq').doNothing())
        .returning(['id'])
        .executeTakeFirst();

      if (!inserted) {
        deduplicated += 1;
      } else if (item.kind === 'attendance_reminder') {
        attendanceQueued += 1;
      } else {
        approvalDigestQueued += 1;
      }
    }

    ctx.audit({
      dateVn: plan.clock.dateVn,
      quietHours: plan.clock.quietHours,
      workday: plan.workday,
      attendanceQueued,
      approvalDigestQueued,
      deduplicated,
    });

    return zHrChatRemindersResult.parse({
      dryRun: false,
      evaluatedAt: plan.clock.evaluatedAtIso,
      dateVn: plan.clock.dateVn,
      quietHours: plan.clock.quietHours,
      workday: plan.workday,
      attendanceCandidates: plan.attendanceCandidates,
      attendanceQueued,
      approvalDigestCandidates: plan.approvalDigestCandidates,
      approvalDigestQueued,
      deduplicated,
      skippedNoChannel: plan.skippedNoChannel,
    });
  },
});

export const hrChatReminderQueries = [hrChatRemindersPreview];
export const hrChatReminderCommands = [hrChatRemindersRun];
