// SPDX-License-Identifier: AGPL-3.0-only
// Stage 15B (S15-2, #7127; #7267 cron sweep): Deterministic VN (+07:00) missing-punch attendance
// reminders and L1/HR pending approval digests over the Stage 15 unified HR chat notification queue (0 AI tokens).
import { sql } from 'kysely';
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
import { orgIncludeVietnamHolidays } from './holidays.ts';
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
const ENQUEUE_BATCH_SIZE = 500;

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

interface HrRemindersSnapshot {
  tenantSlug: string | null;
  soleOwner: boolean;
  members: ReadonlyArray<{ user_id: string; role: MemberRole; le_scope: readonly string[] }>;
  channels: ReadonlyArray<{
    id: string;
    kind: string;
    enabled: boolean;
    saved_by: string;
    created_at: Date | string;
  }>;
  links: ReadonlyArray<{
    id: string;
    user_id: string;
    channel_id: string;
    consent_given_at: Date | string | null;
    revoked_at: Date | string | null;
    created_at: Date | string;
  }>;
  employees: ReadonlyArray<ActiveEmployeeRow>;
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
  departments: ReadonlyArray<{ id: string; legal_entity_id: string; manager_user_id: string | null }>;
  delegations: ReadonlyArray<{ legal_entity_id: string; delegator_user_id: string; delegate_user_id: string }>;
  leavePending: ReadonlyArray<{
    id: string;
    legal_entity_id: string;
    employee_id: string;
    department_id: string | null;
    status: string;
  }>;
  otPending: ReadonlyArray<{
    id: string;
    legal_entity_id: string;
    employee_id: string;
    department_id: string | null;
    status: string;
  }>;
  corrPending: ReadonlyArray<{
    id: string;
    legal_entity_id: string;
    employee_id: string;
    department_id: string | null;
    status: string;
  }>;
  swapPending: ReadonlyArray<{
    id: string;
    legal_entity_id: string;
    requester_employee_id: string;
    target_employee_id: string;
    department_id: string | null;
    status: string;
  }>;
  tripPending: ReadonlyArray<{
    id: string;
    legal_entity_id: string;
    employee_id: string;
    department_id: string | null;
    status: string;
  }>;
  profilePending: ReadonlyArray<{ id: string; legal_entity_id: string; employee_id: string }>;
  letterPending: ReadonlyArray<{ id: string; legal_entity_id: string; employee_id: string }>;
}

interface RemindersPlan {
  clock: VnClockSnapshot;
  workday: boolean;
  planned: PlannedDelivery[];
  attendanceCandidates: number;
  approvalDigestCandidates: number;
  skippedNoChannel: number;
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

function computeRemindersPlanFromSnapshot(
  snapshot: HrRemindersSnapshot,
  clock: VnClockSnapshot,
  workweek: Workweek,
  includeVietnamDefaults = true,
): RemindersPlan {
  const roleByUserId = new Map<string, MemberRole>();
  const leScopeByUserId = new Map<string, readonly string[]>();
  const adminUserIds: string[] = [];
  for (const m of snapshot.members) {
    roleByUserId.set(m.user_id, m.role);
    leScopeByUserId.set(m.user_id, m.le_scope);
    if (m.role === 'owner' || m.role === 'admin') {
      adminUserIds.push(m.user_id);
    }
  }
  const soleOwner = snapshot.soleOwner;
  const inLeScope = (userId: string, legalEntityId: string): boolean => {
    const scope = leScopeByUserId.get(userId);
    if (!scope || scope.length === 0) return false;
    return scope.includes('*') || scope.includes(legalEntityId);
  };

  const standingChannels = snapshot.channels.filter((c) => {
    const saverRole = roleByUserId.get(c.saved_by);
    return saverRole === 'owner' || saverRole === 'admin';
  });
  const standingPersonalIds = new Set(
    standingChannels.filter((c) => c.kind === 'telegram' || c.kind === 'zalo_oa').map((c) => c.id),
  );
  const orgDigestChannel =
    standingChannels.find((c) => c.kind === 'slack') ??
    standingChannels.find((c) => c.kind === 'ludy_messenger') ??
    standingChannels.find((c) => c.kind === 'telegram') ??
    null;

  const personalTelegramByUser = new Map<string, string>();
  for (const link of snapshot.links) {
    if (!link.consent_given_at || link.revoked_at !== null) continue;
    if (!standingPersonalIds.has(link.channel_id)) continue;
    if (!personalTelegramByUser.has(link.user_id)) {
      personalTelegramByUser.set(link.user_id, link.channel_id);
    }
  }

  const holidayByLe = new Map<string, OrgHolidayOverrideEntry[]>();
  for (const h of snapshot.holidays) {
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

  const nonErasedEmpIds = new Set<string>();
  const empByUserId = new Map<string, ActiveEmployeeRow>();
  const activeLinkedEmployees: ActiveEmployeeRow[] = [];
  for (const emp of snapshot.employees) {
    nonErasedEmpIds.add(emp.id);
    if (emp.user_id) {
      empByUserId.set(emp.user_id, emp);
    }
    const endedOn = emp.ended_on ? isoDate(emp.ended_on) : null;
    const empRole = emp.user_id ? roleByUserId.get(emp.user_id) : undefined;
    if (
      emp.status === 'active' &&
      (!endedOn || endedOn >= clock.dateVn) &&
      emp.user_id &&
      (empRole === 'owner' || empRole === 'admin' || empRole === 'member') &&
      inLeScope(emp.user_id, emp.legal_entity_id)
    ) {
      activeLinkedEmployees.push(emp);
    }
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
  for (const s of snapshot.shiftAssignments) {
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
  for (const a of snapshot.attendanceLogs) {
    attendanceByEmployee.set(a.employee_id, {
      checkedInAt: a.checked_in_at,
      checkedOutAt: a.checked_out_at,
      status: a.status,
    });
  }
  const onApprovedLeave = new Set(snapshot.approvedLeaves.map((l) => l.employee_id));

  let anyWorkday = isEffectiveWorkday(clock.dateVn, undefined, workweek, includeVietnamDefaults);
  if (activeLinkedEmployees.length > 0) {
    anyWorkday = activeLinkedEmployees.some((emp) => {
      const overrides = holidayByLe.get(emp.legal_entity_id);
      if (isEffectiveHoliday(clock.dateVn, overrides, includeVietnamDefaults)) return false;
      return shiftByEmployee.has(emp.id) || isEffectiveWorkday(clock.dateVn, overrides, workweek, includeVietnamDefaults);
    });
  } else if (snapshot.holidays.length > 0) {
    const firstLeOverrides = holidayByLe.values().next().value;
    anyWorkday = isEffectiveWorkday(clock.dateVn, firstLeOverrides, workweek, includeVietnamDefaults);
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

  const orgSlug = snapshot.tenantSlug ?? null;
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
  const delegatesByDelegator = new Map<string, Array<{ delegateUserId: string; legalEntityId: string }>>();
  for (const d of snapshot.delegations) {
    const delRole = roleByUserId.get(d.delegate_user_id);
    if (delRole !== 'owner' && delRole !== 'admin' && delRole !== 'member') {
      continue;
    }
    const list = delegatesByDelegator.get(d.delegator_user_id) ?? [];
    list.push({ delegateUserId: d.delegate_user_id, legalEntityId: d.legal_entity_id });
    delegatesByDelegator.set(d.delegator_user_id, list);
  }

  const l1UsersByDept = new Map<string, Set<string>>();
  for (const dept of snapshot.departments) {
    if (!dept.manager_user_id) continue;
    const mgrRole = roleByUserId.get(dept.manager_user_id);
    if (
      (mgrRole !== 'owner' && mgrRole !== 'admin' && mgrRole !== 'member') ||
      !inLeScope(dept.manager_user_id, dept.legal_entity_id)
    ) {
      continue;
    }
    const users = new Set<string>([dept.manager_user_id]);
    for (const del of delegatesByDelegator.get(dept.manager_user_id) ?? []) {
      if (del.legalEntityId !== dept.legal_entity_id) continue;
      const delRole = roleByUserId.get(del.delegateUserId);
      if (
        (delRole === 'owner' || delRole === 'admin' || delRole === 'member') &&
        inLeScope(del.delegateUserId, dept.legal_entity_id)
      ) {
        users.add(del.delegateUserId);
      }
    }
    l1UsersByDept.set(dept.id, users);
  }

  const pendingItemsByApprover = new Map<string, Set<string>>();
  const recordPendingFor = (approverUserId: string, itemKey: string, blockedEmpIds: readonly string[]) => {
    if (!(soleOwner && roleByUserId.get(approverUserId) === 'owner')) {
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

  for (const r of snapshot.leavePending) {
    if (!nonErasedEmpIds.has(r.employee_id)) continue;
    distributeItem({
      key: `leave:${r.id}`,
      blockedEmpIds: [r.employee_id],
      departmentId: r.department_id,
      isL1: r.status === 'pending_l1',
    });
  }
  for (const r of snapshot.otPending) {
    if (!nonErasedEmpIds.has(r.employee_id)) continue;
    distributeItem({
      key: `ot:${r.id}`,
      blockedEmpIds: [r.employee_id],
      departmentId: r.department_id,
      isL1: r.status === 'pending_l1',
    });
  }
  for (const r of snapshot.corrPending) {
    if (!nonErasedEmpIds.has(r.employee_id)) continue;
    distributeItem({
      key: `corr:${r.id}`,
      blockedEmpIds: [r.employee_id],
      departmentId: r.department_id,
      isL1: r.status === 'pending' || r.status === 'pending_l1',
    });
  }
  for (const r of snapshot.swapPending) {
    if (!nonErasedEmpIds.has(r.requester_employee_id) || !nonErasedEmpIds.has(r.target_employee_id)) continue;
    distributeItem({
      key: `swap:${r.id}`,
      blockedEmpIds: [r.requester_employee_id, r.target_employee_id],
      departmentId: r.department_id,
      isL1: true,
    });
  }
  for (const r of snapshot.tripPending) {
    if (!nonErasedEmpIds.has(r.employee_id)) continue;
    distributeItem({
      key: `trip:${r.id}`,
      blockedEmpIds: [r.employee_id],
      departmentId: r.department_id,
      isL1: r.status === 'pending_l1',
    });
  }
  for (const r of snapshot.profilePending) {
    if (!nonErasedEmpIds.has(r.employee_id)) continue;
    distributeItem({
      key: `profile:${r.id}`,
      blockedEmpIds: [r.employee_id],
      departmentId: null,
      isL1: false,
    });
  }
  for (const r of snapshot.letterPending) {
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

async function evaluateRemindersPlan(
  trx: Trx,
  orgId: string,
  input: HrChatRemindersTrigger,
  fallbackNow: Date,
): Promise<RemindersPlan> {
  const evaluatedAt = input.atIso ? new Date(input.atIso) : fallbackNow;
  const clock = resolveVnClock(evaluatedAt);
  const workweek: Workweek = input.workweek ?? 'mon_sat';

  const [
    tenantRow,
    memberRows,
    roleAssignmentRows,
    channelRows,
    linkRows,
    employeeRows,
    holidayRows,
    shiftAssignments,
    attendanceLogs,
    approvedLeaves,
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
      .selectFrom('ludy_kernel.role_assignment')
      .select(['user_id', 'legal_entity_id'])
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
      .select(['id', 'legal_entity_id', 'override_date', 'kind'])
      .where('org_id', '=', orgId)
      .where('override_date', '=', clock.dateVn)
      .execute(),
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
      .where('sa.publish_status', '=', 'published')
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
    trx
      .selectFrom('ludy_hr.department')
      .select(['id', 'legal_entity_id', 'manager_user_id'])
      .where('org_id', '=', orgId)
      .where('archived_at', 'is', null)
      .execute(),
    trx
      .selectFrom('ludy_hr.approval_delegation')
      .select(['legal_entity_id', 'delegator_user_id', 'delegate_user_id'])
      .where('org_id', '=', orgId)
      .where('status', '=', 'active')
      .where('scope', '=', 'hr_operational')
      .where('starts_on', '<=', clock.dateVn)
      .where('ends_on', '>=', clock.dateVn)
      .execute(),
    trx
      .selectFrom('ludy_hr.leave_request')
      .select(['id', 'legal_entity_id', 'employee_id', 'department_id', 'status'])
      .where('org_id', '=', orgId)
      .where('status', 'in', ['pending_l1', 'pending_final'])
      .limit(APPROVAL_SOURCE_LIMIT)
      .execute(),
    trx
      .selectFrom('ludy_hr.overtime_request')
      .select(['id', 'legal_entity_id', 'employee_id', 'department_id', 'status'])
      .where('org_id', '=', orgId)
      .where('status', 'in', ['pending_l1', 'pending_final'])
      .limit(APPROVAL_SOURCE_LIMIT)
      .execute(),
    trx
      .selectFrom('ludy_hr.attendance_correction_request')
      .select(['id', 'legal_entity_id', 'employee_id', 'department_id', 'status'])
      .where('org_id', '=', orgId)
      .where('status', 'in', ['pending', 'pending_l1', 'pending_final'])
      .limit(APPROVAL_SOURCE_LIMIT)
      .execute(),
    trx
      .selectFrom('ludy_hr.shift_swap_request')
      .select(['id', 'legal_entity_id', 'requester_employee_id', 'target_employee_id', 'department_id', 'status'])
      .where('org_id', '=', orgId)
      .where('status', '=', 'pending')
      .limit(APPROVAL_SOURCE_LIMIT)
      .execute(),
    trx
      .selectFrom('ludy_hr.business_trip_request')
      .select(['id', 'legal_entity_id', 'employee_id', 'department_id', 'status'])
      .where('org_id', '=', orgId)
      .where('status', 'in', ['pending_l1', 'pending_final'])
      .limit(APPROVAL_SOURCE_LIMIT)
      .execute(),
    trx
      .selectFrom('ludy_hr.employee_profile_change_request')
      .select(['id', 'legal_entity_id', 'employee_id'])
      .where('org_id', '=', orgId)
      .where('status', '=', 'pending')
      .limit(APPROVAL_SOURCE_LIMIT)
      .execute(),
    trx
      .selectFrom('ludy_hr.employment_letter_request')
      .select(['id', 'legal_entity_id', 'employee_id'])
      .where('org_id', '=', orgId)
      .where('status', '=', 'pending')
      .limit(APPROVAL_SOURCE_LIMIT)
      .execute(),
  ]);

  const assignmentsByUser = new Map<string, Array<string | null>>();
  for (const ra of roleAssignmentRows) {
    const list = assignmentsByUser.get(ra.user_id) ?? [];
    list.push(ra.legal_entity_id);
    assignmentsByUser.set(ra.user_id, list);
  }

  let ownerCount = 0;
  let adminCount = 0;
  const membersWithScope = memberRows.map((m) => {
    if (m.role === 'owner') ownerCount += 1;
    else if (m.role === 'admin') adminCount += 1;
    const raList = assignmentsByUser.get(m.user_id);
    let leScope: string[];
    if (
      m.role === 'owner' ||
      m.role === 'admin' ||
      !raList ||
      raList.length === 0 ||
      raList.some((id) => id === null)
    ) {
      leScope = ['*'];
    } else {
      leScope = [...new Set(raList.filter((id): id is string => id !== null))].sort();
    }
    return {
      user_id: m.user_id,
      role: m.role,
      le_scope: leScope,
    };
  });

  const includeVietnamDefaults = await orgIncludeVietnamHolidays(trx, orgId);
  return computeRemindersPlanFromSnapshot(
    {
      tenantSlug: tenantRow?.slug ?? null,
      soleOwner: ownerCount === 1 && adminCount === 0,
      members: membersWithScope,
      channels: channelRows,
      links: linkRows,
      employees: employeeRows,
      holidays: holidayRows,
      shiftAssignments,
      attendanceLogs,
      approvedLeaves,
      departments,
      delegations,
      leavePending,
      otPending,
      corrPending,
      swapPending,
      tripPending,
      profilePending,
      letterPending,
    },
    clock,
    workweek,
    includeVietnamDefaults,
  );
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

const hrChatRemindersSweep = defineCommand({
  name: 'hr.chat.reminders_sweep',
  input: zHrChatRemindersTrigger,
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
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
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Only a system actor may run HR chat reminders sweep');
    }

    const evaluatedAt = input.atIso ? new Date(input.atIso) : ctx.now;
    const clock = resolveVnClock(evaluatedAt);
    const workweek: Workweek = input.workweek ?? 'mon_sat';
    if (clock.quietHours) {
      return zHrChatRemindersResult.parse({
        dryRun: false,
        evaluatedAt: clock.evaluatedAtIso,
        dateVn: clock.dateVn,
        quietHours: true,
        workday: false,
        attendanceCandidates: 0,
        attendanceQueued: 0,
        approvalDigestCandidates: 0,
        approvalDigestQueued: 0,
        deduplicated: 0,
        skippedNoChannel: 0,
      });
    }

    const { rows: snapRows } = await sql<{ snap: HrRemindersSnapshot | null }>`
      SELECT ludy_hr.chat_reminders_snapshot(${clock.dateVn}::date) AS snap
    `.execute(ctx.trx);
    const snap = snapRows[0]?.snap ?? null;
    if (!snap) {
      return zHrChatRemindersResult.parse({
        dryRun: false,
        evaluatedAt: clock.evaluatedAtIso,
        dateVn: clock.dateVn,
        quietHours: false,
        workday: false,
        attendanceCandidates: 0,
        attendanceQueued: 0,
        approvalDigestCandidates: 0,
        approvalDigestQueued: 0,
        deduplicated: 0,
        skippedNoChannel: 0,
      });
    }

    const includeVietnamDefaults = await orgIncludeVietnamHolidays(ctx.trx, ctx.orgId);
    const plan = computeRemindersPlanFromSnapshot(snap, clock, workweek, includeVietnamDefaults);
    let attendanceQueued = 0;
    let approvalDigestQueued = 0;
    let deduplicated = 0;

    for (let i = 0; i < plan.planned.length; i += ENQUEUE_BATCH_SIZE) {
      const chunk = plan.planned.slice(i, i + ENQUEUE_BATCH_SIZE);
      const payload = chunk.map((item) => ({
        channel_id: item.channelId,
        recipient_user_id: item.recipientUserId,
        kind: item.kind,
        dedupe_key: item.dedupeKey,
        deep_link_path: item.deepLinkPath,
        summary_meta: item.summaryMeta,
      }));
      const { rows: batchRows } = await sql<{
        attendance_queued: number;
        approval_digest_queued: number;
        deduplicated: number;
      }>`
        SELECT attendance_queued, approval_digest_queued, deduplicated
        FROM ludy_hr.chat_delivery_enqueue_batch(${JSON.stringify(payload)}::jsonb)
      `.execute(ctx.trx);
      const batch = batchRows[0];
      if (batch) {
        attendanceQueued += batch.attendance_queued;
        approvalDigestQueued += batch.approval_digest_queued;
        deduplicated += batch.deduplicated;
      }
    }

    ctx.audit({
      dateVn: plan.clock.dateVn,
      quietHours: plan.clock.quietHours,
      workday: plan.workday,
      attendanceQueued,
      approvalDigestQueued,
      deduplicated,
      source: 'worker_sweep',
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
export const hrChatReminderCommands = [hrChatRemindersRun, hrChatRemindersSweep];
