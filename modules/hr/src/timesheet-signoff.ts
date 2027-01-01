// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 19 S19-1 (#8005): Monthly timesheet period lifecycle (publish deterministic snapshot,
// lock with unconfirmed/disputed/missing-checkout/correction blocker checks or justified forceLock,
// reopen before payroll finalization, dispute resolution) + PDPL-safe link-only Chat/Zalo OA notices.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import {
  auditValue,
  buildHrDeepLinkPath,
  tableWrite,
  validateHrChatSummaryMeta,
  zHrSelfTimesheetConfirm,
  zHrSelfTimesheetDispute,
  zHrSelfTimesheetGet,
  zHrSelfTimesheetItem,
  zHrSelfTimesheetList,
  zHrSelfTimesheetListResult,
  zHrTimesheetConfirmationResolveDispute,
  zHrTimesheetConfirmationResolveDisputeResult,
  zHrTimesheetPeriodGet,
  zHrTimesheetPeriodGetResult,
  zHrTimesheetPeriodLock,
  zHrTimesheetPeriodLockResult,
  zHrTimesheetPeriodPublish,
  zHrTimesheetPeriodPublishResult,
  zHrTimesheetPeriodReopen,
  zHrTimesheetPeriodReopenResult,
  type HrSelfTimesheetConfirm,
  type HrSelfTimesheetDispute,
  type HrSelfTimesheetGet,
  type HrSelfTimesheetItem,
  type HrSelfTimesheetList,
  type HrSelfTimesheetListResult,
  type HrTimesheetConfirmationResolveDispute,
  type HrTimesheetConfirmationResolveDisputeResult,
  type HrTimesheetConfirmationStatus,
  type HrTimesheetConfirmationView,
  type HrTimesheetPeriodCounts,
  type HrTimesheetPeriodGet,
  type HrTimesheetPeriodGetResult,
  type HrTimesheetPeriodLock,
  type HrTimesheetPeriodLockResult,
  type HrTimesheetPeriodPublish,
  type HrTimesheetPeriodPublishResult,
  type HrTimesheetPeriodReopen,
  type HrTimesheetPeriodReopenResult,
  type HrTimesheetPeriodStatus,
  type HrTimesheetPeriodView,
  HR_ERASED_NAME,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { computeMonthlyTimesheetSnapshots, type MonthlyEmployeeSnapshotMetrics } from './attendance.ts';
import { MANAGERS, resolveEntity, userOf } from './employees.ts';
import { hrManifest } from './manifest.ts';
import { monthEnd, monthStart } from './payroll-dates.ts';
import { STAFF_ROLES, assertL1Authority, resolveSelfEmployee, selfNotLinked } from './self-helpers.ts';
import { loadVisibleEmployees, resolveManagerScope } from './shifts.ts';
import { loadDepartmentNameMap } from './stage6b-shared.ts';

const TIMESHEET_PERIOD = hrManifest.tables.ludy_hr.timesheet_period;
const TIMESHEET_CONFIRMATION = hrManifest.tables.ludy_hr.timesheet_confirmation;
const FINALIZED_PAYROLL_STATUSES = ['approved', 'paid', 'closed'] as const;
const PENDING_CORRECTION_STATUSES = ['pending', 'pending_l1', 'pending_final'] as const;

const periodNotFound = () =>
  new DomainError('HR_TIMESHEET_PERIOD_NOT_FOUND', 404, 'Không tìm thấy kỳ chốt bảng công này');
const confirmationNotFound = () =>
  new DomainError('HR_TIMESHEET_CONFIRMATION_NOT_FOUND', 404, 'Không tìm thấy dòng xác nhận công này');

const isoTs = (value: Date | string | null | undefined): string | null =>
  value === null || value === undefined ? null : new Date(value).toISOString();

function isTimestampMatch(expectedIso: string, actual: Date | string | null | undefined): boolean {
  const actualIso = isoTs(actual);
  if (actualIso === null) return false;
  const expectedMs = Date.parse(expectedIso);
  const actualMs = Date.parse(actualIso);
  return Number.isFinite(expectedMs) && Number.isFinite(actualMs) && expectedMs === actualMs;
}

const fixed2 = (value: string | number): string => money(value).toDecimalPlaces(2).toFixed(2);

function emptyCounts(): HrTimesheetPeriodCounts {
  return { total: 0, pending: 0, confirmed: 0, disputed: 0, resolved: 0 };
}

function summarizeCounts(rows: ReadonlyArray<{ status: HrTimesheetConfirmationStatus }>): HrTimesheetPeriodCounts {
  const counts = emptyCounts();
  for (const row of rows) {
    counts.total += 1;
    if (row.status === 'pending') counts.pending += 1;
    else if (row.status === 'confirmed') counts.confirmed += 1;
    else if (row.status === 'disputed') counts.disputed += 1;
    else if (row.status === 'resolved') counts.resolved += 1;
  }
  return counts;
}

function periodAdvisoryKey(orgId: string, legalEntityId: string, month: string): string {
  return `${orgId}:hr_timesheet_period:${legalEntityId}:${month}`;
}

async function lockPeriodKey(trx: CommandContext['trx'], key: string): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

async function lockPeriodKeyShared(trx: CommandContext['trx'], key: string): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

// Acquire the canonical exclusive advisory key before FOR UPDATE so lock/reopen/publish serialize
// cleanly against shared confirmation transactions without lock-order cycles.
async function selectPeriodForUpdateById(trx: CommandContext['trx'], orgId: string, periodId: string) {
  const periodRef = await trx
    .selectFrom('ludy_hr.timesheet_period')
    .select(['legal_entity_id', 'month'])
    .where('org_id', '=', orgId)
    .where('id', '=', periodId)
    .executeTakeFirst();
  if (!periodRef) return undefined;

  await lockPeriodKey(trx, periodAdvisoryKey(orgId, periodRef.legal_entity_id, periodRef.month));

  return trx
    .selectFrom('ludy_hr.timesheet_period')
    .selectAll()
    .where('org_id', '=', orgId)
    .where('id', '=', periodId)
    .forUpdate()
    .executeTakeFirst();
}

// Non-admin employees and L1 managers must NOT run SELECT ... FOR SHARE on timesheet_period because
// PostgreSQL applies timesheet_period_update (admin/owner-only) to FOR SHARE. A shared advisory lock
// serializes with exclusive lockPeriodKey without triggering FOR UPDATE RLS or blocking peers.
async function readPeriodWithSharedLock(
  trx: CommandContext['trx'],
  orgId: string,
  legalEntityId: string,
  periodId: string,
) {
  const periodRef = await trx
    .selectFrom('ludy_hr.timesheet_period')
    .select(['id', 'legal_entity_id', 'month'])
    .where('org_id', '=', orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('id', '=', periodId)
    .executeTakeFirst();
  if (!periodRef) return undefined;

  await lockPeriodKeyShared(trx, periodAdvisoryKey(orgId, periodRef.legal_entity_id, periodRef.month));

  return trx
    .selectFrom('ludy_hr.timesheet_period')
    .selectAll()
    .where('org_id', '=', orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('id', '=', periodId)
    .executeTakeFirst();
}

function toPeriodView(row: {
  id: string;
  legal_entity_id: string;
  month: string;
  status: HrTimesheetPeriodStatus;
  deadline_at: Date | string | null;
  published_at: Date | string | null;
  published_by: string | null;
  locked_at: Date | string | null;
  locked_by: string | null;
  lock_note: string | null;
  reopened_at: Date | string | null;
  reopened_by: string | null;
  reopen_reason: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}): HrTimesheetPeriodView {
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    month: row.month,
    status: row.status,
    deadlineAt: isoTs(row.deadline_at),
    publishedAt: isoTs(row.published_at),
    publishedBy: row.published_by,
    lockedAt: isoTs(row.locked_at),
    lockedBy: row.locked_by,
    lockNote: row.lock_note,
    reopenedAt: isoTs(row.reopened_at),
    reopenedBy: row.reopened_by,
    reopenReason: row.reopen_reason,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function toConfirmationView(
  row: {
    id: string;
    legal_entity_id: string;
    period_id: string;
    employee_id: string;
    department_id: string | null;
    standard_days: string;
    worked_days: string;
    worked_hours: string;
    paid_leave_days: string;
    unpaid_days: string;
    ot_weekday_hours: string;
    ot_weekend_hours: string;
    ot_holiday_hours: string;
    night_hours: string;
    late_count: number;
    early_leave_count: number;
    missing_checkout_count: number;
    status: HrTimesheetConfirmationStatus;
    confirmed_at: Date | string | null;
    confirmed_by: string | null;
    disputed_at: Date | string | null;
    dispute_reason: string | null;
    correction_id: string | null;
    resolved_at: Date | string | null;
    resolved_by: string | null;
    resolution_note: string | null;
    snapshot_at: Date | string;
    updated_at: Date | string;
  },
  employeeName: string,
  departmentName: string | null,
): HrTimesheetConfirmationView {
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    periodId: row.period_id,
    employeeId: row.employee_id,
    employeeName,
    departmentId: row.department_id,
    departmentName,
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
    status: row.status,
    confirmedAt: isoTs(row.confirmed_at),
    confirmedBy: row.confirmed_by,
    disputedAt: isoTs(row.disputed_at),
    disputeReason: row.dispute_reason,
    correctionId: row.correction_id,
    resolvedAt: isoTs(row.resolved_at),
    resolvedBy: row.resolved_by,
    resolutionNote: row.resolution_note,
    snapshotAt: new Date(row.snapshot_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function hasNumericSnapshotChanged(
  existing: {
    standard_days: string;
    worked_days: string;
    worked_hours: string;
    paid_leave_days: string;
    unpaid_days: string;
    ot_weekday_hours: string;
    ot_weekend_hours: string;
    ot_holiday_hours: string;
    night_hours: string;
    late_count: number;
    early_leave_count: number;
    missing_checkout_count: number;
  },
  snap: MonthlyEmployeeSnapshotMetrics,
): boolean {
  return (
    !money(existing.standard_days).eq(money(snap.standardDays)) ||
    !money(existing.worked_days).eq(money(snap.workedDays)) ||
    !money(existing.worked_hours).eq(money(snap.workedHours)) ||
    !money(existing.paid_leave_days).eq(money(snap.paidLeaveDays)) ||
    !money(existing.unpaid_days).eq(money(snap.unpaidDays)) ||
    !money(existing.ot_weekday_hours).eq(money(snap.otWeekdayHours)) ||
    !money(existing.ot_weekend_hours).eq(money(snap.otWeekendHours)) ||
    !money(existing.ot_holiday_hours).eq(money(snap.otHolidayHours)) ||
    !money(existing.night_hours).eq(money(snap.nightHours)) ||
    existing.late_count !== snap.lateCount ||
    existing.early_leave_count !== snap.earlyLeaveCount ||
    existing.missing_checkout_count !== snap.missingCheckoutCount
  );
}

function computeSnapshotDigest(month: string, snap: MonthlyEmployeeSnapshotMetrics): string {
  return createHash('sha256')
    .update(
      [
        month,
        fixed2(snap.standardDays),
        fixed2(snap.workedDays),
        fixed2(snap.workedHours),
        fixed2(snap.paidLeaveDays),
        fixed2(snap.unpaidDays),
        fixed2(snap.otWeekdayHours),
        fixed2(snap.otWeekendHours),
        fixed2(snap.otHolidayHours),
        fixed2(snap.nightHours),
        String(snap.lateCount),
        String(snap.earlyLeaveCount),
        String(snap.missingCheckoutCount),
      ].join('|'),
    )
    .digest('hex')
    .slice(0, 16);
}

interface ChatNoticeTarget {
  userId: string | null;
  dedupeKey: string;
}

async function enqueueTimesheetChatNotices(
  ctx: CommandContext,
  args: {
    periodId: string;
    month: string;
    kind: 'timesheet_published' | 'timesheet_dispute_resolved';
    title: string;
    status: string;
    targets: readonly ChatNoticeTarget[];
  },
): Promise<{ queuedChatCount: number; deduplicatedChatCount: number; skippedNoOptInCount: number }> {
  if (args.targets.length === 0) {
    return { queuedChatCount: 0, deduplicatedChatCount: 0, skippedNoOptInCount: 0 };
  }

  const [tenant, personalChannels] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['slug'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_hr.chat_channel as c')
      .innerJoin('ludy_kernel.tenant_member as tm', (j) =>
        j.onRef('tm.org_id', '=', 'c.org_id').onRef('tm.user_id', '=', 'c.saved_by'),
      )
      .select(['c.id'])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.enabled', '=', true)
      .where('c.kind', 'in', ['telegram', 'zalo_oa'])
      .where('tm.role', 'in', ['owner', 'admin'])
      .orderBy('c.created_at', 'asc')
      .orderBy('c.id', 'asc')
      .execute(),
  ]);

  const deepLinkPath = buildHrDeepLinkPath(tenant?.slug, `/hr/my?timesheetPeriodId=${args.periodId}`);
  if (!deepLinkPath) {
    throw new DomainError('HR_CHAT_DEEP_LINK_INVALID', 422, 'Đường dẫn thông báo HR không hợp lệ');
  }

  const metaResult = validateHrChatSummaryMeta({
    event: args.kind,
    kind: args.kind,
    period: args.month,
    status: args.status,
    title: args.title,
  });
  if (!metaResult.ok) {
    throw new DomainError(metaResult.code, 422, metaResult.message);
  }
  const serializedMeta = JSON.stringify(metaResult.value);

  const personalChannelIds = personalChannels.map((c) => c.id);
  const candidateUserIds = [
    ...new Set(args.targets.map((t) => t.userId).filter((id): id is string => id !== null)),
  ];

  const activeStaffMembers =
    personalChannelIds.length > 0 && candidateUserIds.length > 0
      ? await ctx.trx
          .selectFrom('ludy_kernel.tenant_member')
          .select(['user_id'])
          .where('org_id', '=', ctx.orgId)
          .where('user_id', 'in', candidateUserIds)
          .where('role', 'in', ['owner', 'admin', 'member'])
          .execute()
      : [];
  const activeUserSet = new Set(activeStaffMembers.map((m) => m.user_id));

  const activeLinks =
    personalChannelIds.length > 0 && activeUserSet.size > 0
      ? await ctx.trx
          .selectFrom('ludy_hr.member_chat_link')
          .select(['user_id', 'channel_id'])
          .where('org_id', '=', ctx.orgId)
          .where('kind', 'in', ['telegram', 'zalo_oa'])
          .where('revoked_at', 'is', null)
          .where('consent_given_at', 'is not', null)
          .where('channel_id', 'in', personalChannelIds)
          .where('user_id', 'in', [...activeUserSet])
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .execute()
      : [];

  const linkByUser = new Map<string, string>();
  for (const link of activeLinks) {
    if (!linkByUser.has(link.user_id)) {
      linkByUser.set(link.user_id, link.channel_id);
    }
  }

  const deliveries: Array<{
    org_id: string;
    channel_id: string;
    recipient_user_id: string;
    kind: string;
    dedupe_key: string;
    deep_link_path: string;
    summary_meta: string;
    status: 'queued';
  }> = [];

  for (const target of args.targets) {
    if (!target.userId || !activeUserSet.has(target.userId)) continue;
    const channelId = linkByUser.get(target.userId);
    if (!channelId) continue;
    deliveries.push({
      org_id: ctx.orgId,
      channel_id: channelId,
      recipient_user_id: target.userId,
      kind: args.kind,
      dedupe_key: target.dedupeKey,
      deep_link_path: deepLinkPath,
      summary_meta: serializedMeta,
      status: 'queued',
    });
  }

  const skippedNoOptInCount = Math.max(0, args.targets.length - deliveries.length);
  let queuedChatCount = 0;
  if (deliveries.length > 0) {
    const inserted = await ctx.trx
      .insertInto('ludy_hr.chat_delivery')
      .values(deliveries)
      .onConflict((oc) => oc.constraint('chat_delivery_dedupe_uq').doNothing())
      .returning(['id'])
      .execute();
    queuedChatCount = inserted.length;
  }

  return {
    queuedChatCount,
    deduplicatedChatCount: deliveries.length - queuedChatCount,
    skippedNoOptInCount,
  };
}

export interface TimesheetPeriodAggregateRow {
  employeeId: string;
  employeeStatus: string;
  departmentId: string | null;
  status: HrTimesheetConfirmationStatus;
  lateCount: number;
  earlyLeaveCount: number;
  missingCheckoutCount: number;
}

export interface TimesheetPeriodAggregateCoreResult {
  legalEntityId: string;
  month: string;
  hasPeriod: boolean;
  periodStatus: HrTimesheetPeriodStatus | null;
  rows: TimesheetPeriodAggregateRow[];
  counts: HrTimesheetPeriodCounts;
}

/**
 * PDPL-safe aggregate core reused by Vy -> HR dispatch (`timesheet_signoff_and_exceptions_pack`).
 * Strictly filters `e.erased_at IS NULL` in SQL and never fetches display names, dispute_reason,
 * resolution_note, lock_note, reopen_reason, or individual worked-hours/salary fields.
 */
export async function computeTimesheetPeriodAggregateCore(
  ctx: QueryContext,
  input: HrTimesheetPeriodGet,
): Promise<TimesheetPeriodAggregateCoreResult> {
  const parsed = zHrTimesheetPeriodGet.parse(input);
  const { isAdmin, legalEntityId, managedDeptIds } = await resolveManagerScope(
    ctx,
    parsed.legalEntityId,
    parsed.departmentId,
  );

  const period = await ctx.trx
    .selectFrom('ludy_hr.timesheet_period')
    .select(['id', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('month', '=', parsed.month)
    .executeTakeFirst();

  if (!period) {
    return {
      legalEntityId,
      month: parsed.month,
      hasPeriod: false,
      periodStatus: null,
      rows: [],
      counts: emptyCounts(),
    };
  }

  let confQ = ctx.trx
    .selectFrom('ludy_hr.timesheet_confirmation as tc')
    .innerJoin('ludy_hr.payroll_employee as e', (join) =>
      join.onRef('e.org_id', '=', 'tc.org_id').onRef('e.id', '=', 'tc.employee_id'),
    )
    .select([
      'tc.employee_id',
      'e.status as employee_status',
      'tc.department_id',
      'tc.status',
      'tc.late_count',
      'tc.early_leave_count',
      'tc.missing_checkout_count',
    ])
    .where('tc.org_id', '=', ctx.orgId)
    .where('tc.period_id', '=', period.id)
    .where('e.erased_at', 'is', null);

  if (!isAdmin) {
    confQ = confQ.where('tc.department_id', 'in', [...managedDeptIds]);
  }
  if (parsed.departmentId) {
    confQ = confQ.where('tc.department_id', '=', parsed.departmentId);
  }

  const scopedRows = await confQ.orderBy('tc.created_at', 'asc').orderBy('tc.id', 'asc').execute();
  const counts = summarizeCounts(scopedRows);

  return {
    legalEntityId,
    month: parsed.month,
    hasPeriod: true,
    periodStatus: period.status,
    rows: scopedRows.map((row) => ({
      employeeId: row.employee_id,
      employeeStatus: row.employee_status,
      departmentId: row.department_id,
      status: row.status,
      lateCount: row.late_count,
      earlyLeaveCount: row.early_leave_count,
      missingCheckoutCount: row.missing_checkout_count,
    })),
    counts,
  };
}

export const timesheetPeriodGet = defineQuery({
  name: 'hr.timesheet_period.get',
  input: zHrTimesheetPeriodGet,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input: HrTimesheetPeriodGet): Promise<HrTimesheetPeriodGetResult> => {
    const parsed = zHrTimesheetPeriodGet.parse(input);
    const { isAdmin, legalEntityId, managedDeptIds } = await resolveManagerScope(
      ctx,
      parsed.legalEntityId,
      parsed.departmentId,
    );

    const period = await ctx.trx
      .selectFrom('ludy_hr.timesheet_period')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('month', '=', parsed.month)
      .executeTakeFirst();

    if (!period) {
      return zHrTimesheetPeriodGetResult.parse({
        legalEntityId,
        month: parsed.month,
        period: null,
        rows: [],
        counts: emptyCounts(),
      });
    }

    let confQ = ctx.trx
      .selectFrom('ludy_hr.timesheet_confirmation')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('period_id', '=', period.id);

    if (!isAdmin) {
      confQ = confQ.where('department_id', 'in', [...managedDeptIds]);
    }
    if (parsed.departmentId) {
      confQ = confQ.where('department_id', '=', parsed.departmentId);
    }

    const scopedRows = await confQ.orderBy('created_at', 'asc').orderBy('id', 'asc').execute();
    const counts = summarizeCounts(scopedRows);
    const visibleRows = parsed.status ? scopedRows.filter((r) => r.status === parsed.status) : scopedRows;

    const empIds = [...new Set(visibleRows.map((r) => r.employee_id))];
    const deptIds = [
      ...new Set(visibleRows.map((r) => r.department_id).filter((id): id is string => id !== null)),
    ];

    const [deptMap, empNameMap] = await Promise.all([
      loadDepartmentNameMap(ctx.trx, ctx.orgId, deptIds),
      (async (): Promise<Map<string, string>> => {
        const out = new Map<string, string>();
        if (empIds.length === 0) return out;
        if (isAdmin) {
          const empRows = await ctx.trx
            .selectFrom('ludy_hr.payroll_employee')
            .select(['id', 'display_name', 'erased_at'])
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', empIds)
            .execute();
          for (const e of empRows) {
            out.set(e.id, e.erased_at !== null ? HR_ERASED_NAME : e.display_name);
          }
          return out;
        }
        const visibleEmps = await loadVisibleEmployees(ctx.trx, ctx.orgId, legalEntityId);
        for (const e of visibleEmps) {
          out.set(e.id, e.display_name);
        }
        return out;
      })(),
    ]);

    const mappedRows = visibleRows
      .map((row) =>
        toConfirmationView(
          row,
          empNameMap.get(row.employee_id) ?? `Nhân viên #${row.employee_id.slice(0, 8)}`,
          row.department_id ? (deptMap.get(row.department_id)?.name ?? null) : null,
        ),
      )
      .sort((a, b) => a.employeeName.localeCompare(b.employeeName, 'vi'));

    return zHrTimesheetPeriodGetResult.parse({
      legalEntityId,
      month: parsed.month,
      period: toPeriodView(period),
      rows: mappedRows,
      counts,
    });
  },
});

export const timesheetPeriodPublish = defineCommand({
  name: 'hr.timesheet_period.publish',
  input: zHrTimesheetPeriodPublish,
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'timesheet_period', [
      'legal_entity_id',
      'month',
      'status',
      'deadline_at',
      'published_at',
      'published_by',
      'created_by',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'timesheet_confirmation', [
      'legal_entity_id',
      'period_id',
      'employee_id',
      'department_id',
      'standard_days',
      'worked_days',
      'worked_hours',
      'paid_leave_days',
      'unpaid_days',
      'ot_weekday_hours',
      'ot_weekend_hours',
      'ot_holiday_hours',
      'night_hours',
      'late_count',
      'early_leave_count',
      'missing_checkout_count',
      'status',
      'confirmed_at',
      'confirmed_by',
      'resolved_at',
      'resolved_by',
      'resolution_note',
      'snapshot_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'chat_delivery', [
      'channel_id',
      'recipient_user_id',
      'kind',
      'dedupe_key',
      'deep_link_path',
      'summary_meta',
      'status',
    ]),
  ],
  handler: async (ctx, input: HrTimesheetPeriodPublish): Promise<HrTimesheetPeriodPublishResult> => {
    const parsed = zHrTimesheetPeriodPublish.parse(input);
    const callerUserId = userOf(ctx.actor);
    const legalEntityId = await resolveEntity(ctx, parsed.legalEntityId);

    await lockPeriodKey(ctx.trx, periodAdvisoryKey(ctx.orgId, legalEntityId, parsed.month));

    const existingPeriod = await ctx.trx
      .selectFrom('ludy_hr.timesheet_period')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('month', '=', parsed.month)
      .forUpdate()
      .executeTakeFirst();

    if (existingPeriod?.status === 'locked') {
      throw new DomainError(
        'HR_TIMESHEET_PERIOD_LOCKED',
        409,
        'Kỳ chốt bảng công tháng này đã khóa. Cần mở lại kỳ công trước khi phát hành lại',
      );
    }

    const nextDeadline =
      parsed.deadlineAt === undefined
        ? (existingPeriod?.deadline_at ?? null)
        : parsed.deadlineAt === null
          ? null
          : new Date(parsed.deadlineAt);

    const period = existingPeriod
      ? await ctx.trx
          .updateTable('ludy_hr.timesheet_period')
          .set({
            status: 'published',
            deadline_at: nextDeadline,
            published_at: ctx.now,
            published_by: callerUserId,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existingPeriod.id)
          .returningAll()
          .executeTakeFirstOrThrow()
      : await ctx.trx
          .insertInto('ludy_hr.timesheet_period')
          .values({
            org_id: ctx.orgId,
            legal_entity_id: legalEntityId,
            month: parsed.month,
            status: 'published',
            deadline_at: nextDeadline,
            published_at: ctx.now,
            published_by: callerUserId,
            created_by: callerUserId,
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .returningAll()
          .executeTakeFirstOrThrow();

    const [snapshots, existingConfirmations] = await Promise.all([
      computeMonthlyTimesheetSnapshots(ctx.trx, {
        orgId: ctx.orgId,
        legalEntityId,
        month: parsed.month,
      }),
      ctx.trx
        .selectFrom('ludy_hr.timesheet_confirmation')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('period_id', '=', period.id)
        .forUpdate()
        .execute(),
    ]);

    const existingByEmp = new Map(existingConfirmations.map((row) => [row.employee_id, row]));
    const toInsert: Array<{
      org_id: string;
      legal_entity_id: string;
      period_id: string;
      employee_id: string;
      department_id: string | null;
      standard_days: string;
      worked_days: string;
      worked_hours: string;
      paid_leave_days: string;
      unpaid_days: string;
      ot_weekday_hours: string;
      ot_weekend_hours: string;
      ot_holiday_hours: string;
      night_hours: string;
      late_count: number;
      early_leave_count: number;
      missing_checkout_count: number;
      status: 'pending';
      snapshot_at: Date;
      created_at: Date;
      updated_at: Date;
    }> = [];

    let snapshotCreatedCount = 0;
    let snapshotUpdatedCount = 0;
    let snapshotUnchangedCount = 0;
    let reconfirmedResetCount = 0;

    for (const snap of snapshots) {
      const existing = existingByEmp.get(snap.employeeId);
      if (!existing) {
        toInsert.push({
          org_id: ctx.orgId,
          legal_entity_id: legalEntityId,
          period_id: period.id,
          employee_id: snap.employeeId,
          department_id: snap.departmentId,
          standard_days: snap.standardDays,
          worked_days: snap.workedDays,
          worked_hours: snap.workedHours,
          paid_leave_days: snap.paidLeaveDays,
          unpaid_days: snap.unpaidDays,
          ot_weekday_hours: snap.otWeekdayHours,
          ot_weekend_hours: snap.otWeekendHours,
          ot_holiday_hours: snap.otHolidayHours,
          night_hours: snap.nightHours,
          late_count: snap.lateCount,
          early_leave_count: snap.earlyLeaveCount,
          missing_checkout_count: snap.missingCheckoutCount,
          status: 'pending',
          snapshot_at: ctx.now,
          created_at: ctx.now,
          updated_at: ctx.now,
        });
        snapshotCreatedCount += 1;
        continue;
      }

      const changed = hasNumericSnapshotChanged(existing, snap);
      if (!changed) {
        if (existing.department_id !== snap.departmentId) {
          await ctx.trx
            .updateTable('ludy_hr.timesheet_confirmation')
            .set({ department_id: snap.departmentId, updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', existing.id)
            .execute();
        }
        snapshotUnchangedCount += 1;
        continue;
      }

      const resetToPending = existing.status === 'confirmed' || existing.status === 'resolved';
      if (resetToPending) reconfirmedResetCount += 1;
      snapshotUpdatedCount += 1;

      await ctx.trx
        .updateTable('ludy_hr.timesheet_confirmation')
        .set({
          department_id: snap.departmentId,
          standard_days: snap.standardDays,
          worked_days: snap.workedDays,
          worked_hours: snap.workedHours,
          paid_leave_days: snap.paidLeaveDays,
          unpaid_days: snap.unpaidDays,
          ot_weekday_hours: snap.otWeekdayHours,
          ot_weekend_hours: snap.otWeekendHours,
          ot_holiday_hours: snap.otHolidayHours,
          night_hours: snap.nightHours,
          late_count: snap.lateCount,
          early_leave_count: snap.earlyLeaveCount,
          missing_checkout_count: snap.missingCheckoutCount,
          status: resetToPending ? 'pending' : existing.status,
          confirmed_at: resetToPending ? null : existing.confirmed_at,
          confirmed_by: resetToPending ? null : existing.confirmed_by,
          resolved_at: resetToPending ? null : existing.resolved_at,
          resolved_by: resetToPending ? null : existing.resolved_by,
          resolution_note: resetToPending ? null : existing.resolution_note,
          snapshot_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    }

    if (toInsert.length > 0) {
      await ctx.trx
        .insertInto('ludy_hr.timesheet_confirmation')
        .values(toInsert)
        .onConflict((oc) => oc.columns(['org_id', 'period_id', 'employee_id']).doNothing())
        .execute();
    }

    const allConfirmations = await ctx.trx
      .selectFrom('ludy_hr.timesheet_confirmation')
      .select(['status'])
      .where('org_id', '=', ctx.orgId)
      .where('period_id', '=', period.id)
      .execute();
    const counts = summarizeCounts(allConfirmations);

    let chatCounts = { queuedChatCount: 0, deduplicatedChatCount: 0, skippedNoOptInCount: 0 };
    if (parsed.notifyEmployees && snapshots.length > 0) {
      await ctx.emit('hr.timesheet.published', {
        periodId: period.id,
        legalEntityId,
      });
      chatCounts = await enqueueTimesheetChatNotices(ctx, {
        periodId: period.id,
        month: period.month,
        kind: 'timesheet_published',
        title: `Ludy HR: Bảng chấm công tháng ${period.month} đã mở để xác nhận`,
        status: 'published',
        targets: snapshots.map((snap) => ({
          userId: snap.userId,
          dedupeKey: `timesheet_pub:${period.id}:${snap.employeeId}:${computeSnapshotDigest(period.month, snap)}`,
        })),
      });
    }

    ctx.audit({
      periodId: period.id,
      legalEntityId,
      month: period.month,
      snapshotCreatedCount,
      snapshotUpdatedCount,
      snapshotUnchangedCount,
      reconfirmedResetCount,
      notifyEmployees: parsed.notifyEmployees,
      queuedChatCount: chatCounts.queuedChatCount,
      deduplicatedChatCount: chatCounts.deduplicatedChatCount,
      skippedNoOptInCount: chatCounts.skippedNoOptInCount,
    });

    return zHrTimesheetPeriodPublishResult.parse({
      period: toPeriodView(period),
      counts,
      snapshotCreatedCount,
      snapshotUpdatedCount,
      snapshotUnchangedCount,
      reconfirmedResetCount,
      queuedChatCount: chatCounts.queuedChatCount,
      deduplicatedChatCount: chatCounts.deduplicatedChatCount,
      skippedNoOptInCount: chatCounts.skippedNoOptInCount,
    });
  },
});

export const timesheetPeriodLock = defineCommand({
  name: 'hr.timesheet_period.lock',
  input: zHrTimesheetPeriodLock,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.timesheet_period', id: input.periodId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'timesheet_period', [
      'status',
      'locked_at',
      'locked_by',
      'lock_note',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrTimesheetPeriodLock): Promise<HrTimesheetPeriodLockResult> => {
    const parsed = zHrTimesheetPeriodLock.parse(input);
    const callerUserId = userOf(ctx.actor);

    const period = await selectPeriodForUpdateById(ctx.trx, ctx.orgId, parsed.periodId);
    if (!period) throw periodNotFound();

    if (period.status !== 'published') {
      throw new DomainError(
        'HR_TIMESHEET_PERIOD_INVALID_STATE',
        409,
        period.status === 'locked'
          ? 'Kỳ chốt bảng công này đã ở trạng thái khóa'
          : 'Chỉ có thể chốt khóa kỳ công sau khi đã phát hành cho nhân viên',
      );
    }

    const start = monthStart(period.month);
    const end = monthEnd(period.month);

    const [confirmations, pendingCorrectionRow] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_hr.timesheet_confirmation as tc')
        .innerJoin('ludy_hr.payroll_employee as e', (j) =>
          j.onRef('e.org_id', '=', 'tc.org_id').onRef('e.id', '=', 'tc.employee_id'),
        )
        .select(['tc.status', 'tc.missing_checkout_count', 'e.status as emp_status', 'e.erased_at'])
        .where('tc.org_id', '=', ctx.orgId)
        .where('tc.period_id', '=', period.id)
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.attendance_correction_request')
        .select(sql<string>`count(*)`.as('n'))
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', period.legal_entity_id)
        .where('attendance_date', '>=', start)
        .where('attendance_date', '<=', end)
        .where('status', 'in', [...PENDING_CORRECTION_STATUSES])
        .executeTakeFirstOrThrow(),
    ]);

    const counts = summarizeCounts(confirmations);
    const activeRows = confirmations.filter((r) => r.erased_at === null && r.emp_status === 'active');
    const missingCheckoutEmployees = activeRows.filter((r) => r.missing_checkout_count > 0).length;
    const pendingCorrections = Number(pendingCorrectionRow.n);

    const hasBlockers =
      counts.disputed > 0 || counts.pending > 0 || missingCheckoutEmployees > 0 || pendingCorrections > 0;

    if (hasBlockers && !parsed.forceLock) {
      throw new DomainError(
        'HR_TIMESHEET_LOCK_BLOCKED',
        409,
        `Chưa thể chốt bảng công: còn ${counts.disputed} phản hồi đang chờ xử lý, ${counts.pending} người chưa xác nhận, ${missingCheckoutEmployees} người thiếu check-out và ${pendingCorrections} đơn giải trình công chờ duyệt`,
      );
    }

    const trimmedNote = parsed.lockNote?.trim() ?? null;
    if (parsed.forceLock && (!trimmedNote || trimmedNote.length < 3)) {
      throw new DomainError(
        'HR_TIMESHEET_LOCK_NOTE_REQUIRED',
        422,
        'Vui lòng nhập lý do rõ ràng (tối thiểu 3 ký tự) khi cưỡng chế chốt bảng công',
      );
    }

    const updated = await ctx.trx
      .updateTable('ludy_hr.timesheet_period')
      .set({
        status: 'locked',
        locked_at: ctx.now,
        locked_by: callerUserId,
        lock_note: trimmedNote,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', period.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({
      periodId: updated.id,
      legalEntityId: updated.legal_entity_id,
      month: updated.month,
      forceLock: parsed.forceLock,
      blockers: {
        disputed: counts.disputed,
        pending: counts.pending,
        missingCheckoutEmployees,
        pendingCorrections,
      },
      lockNote: auditValue(TIMESHEET_PERIOD, 'lock_note', trimmedNote),
    });

    return zHrTimesheetPeriodLockResult.parse({
      period: toPeriodView(updated),
      counts,
    });
  },
});

export const timesheetPeriodReopen = defineCommand({
  name: 'hr.timesheet_period.reopen',
  input: zHrTimesheetPeriodReopen,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.timesheet_period', id: input.periodId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'timesheet_period', [
      'status',
      'reopened_at',
      'reopened_by',
      'reopen_reason',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrTimesheetPeriodReopen): Promise<HrTimesheetPeriodReopenResult> => {
    const parsed = zHrTimesheetPeriodReopen.parse(input);
    const callerUserId = userOf(ctx.actor);

    const period = await selectPeriodForUpdateById(ctx.trx, ctx.orgId, parsed.periodId);
    if (!period) throw periodNotFound();

    if (period.status !== 'locked') {
      throw new DomainError('HR_TIMESHEET_PERIOD_NOT_LOCKED', 409, 'Chỉ có thể mở lại kỳ công đang ở trạng thái đã khóa');
    }

    const [finalizedRun, confirmations] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_hr.payroll_run')
        .select(['id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', period.legal_entity_id)
        .where('month', '=', period.month)
        .where('status', 'in', [...FINALIZED_PAYROLL_STATUSES])
        .limit(1)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_hr.timesheet_confirmation')
        .select(['status'])
        .where('org_id', '=', ctx.orgId)
        .where('period_id', '=', period.id)
        .execute(),
    ]);

    if (finalizedRun) {
      throw new DomainError(
        'HR_TIMESHEET_PAYROLL_FINALIZED',
        409,
        'Kỳ lương tháng này đã được duyệt hoặc chi trả, không thể mở lại kỳ chấm công',
      );
    }

    const updated = await ctx.trx
      .updateTable('ludy_hr.timesheet_period')
      .set({
        status: 'published',
        reopened_at: ctx.now,
        reopened_by: callerUserId,
        reopen_reason: parsed.reopenReason,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', period.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({
      periodId: updated.id,
      legalEntityId: updated.legal_entity_id,
      month: updated.month,
      reopenReason: auditValue(TIMESHEET_PERIOD, 'reopen_reason', parsed.reopenReason),
    });

    return zHrTimesheetPeriodReopenResult.parse({
      period: toPeriodView(updated),
      counts: summarizeCounts(confirmations),
    });
  },
});

export const timesheetConfirmationResolveDispute = defineCommand({
  name: 'hr.timesheet_confirmation.resolve_dispute',
  input: zHrTimesheetConfirmationResolveDispute,
  risk: 'R2',
  sideEffect: 'external',
  access: STAFF_ROLES,
  target: (input) => ({ type: 'hr.timesheet_confirmation', id: input.confirmationId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'timesheet_confirmation', [
      'department_id',
      'standard_days',
      'worked_days',
      'worked_hours',
      'paid_leave_days',
      'unpaid_days',
      'ot_weekday_hours',
      'ot_weekend_hours',
      'ot_holiday_hours',
      'night_hours',
      'late_count',
      'early_leave_count',
      'missing_checkout_count',
      'status',
      'confirmed_at',
      'confirmed_by',
      'resolved_at',
      'resolved_by',
      'resolution_note',
      'snapshot_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'chat_delivery', [
      'channel_id',
      'recipient_user_id',
      'kind',
      'dedupe_key',
      'deep_link_path',
      'summary_meta',
      'status',
    ]),
  ],
  handler: async (
    ctx,
    input: HrTimesheetConfirmationResolveDispute,
  ): Promise<HrTimesheetConfirmationResolveDisputeResult> => {
    const parsed = zHrTimesheetConfirmationResolveDispute.parse(input);
    const callerUserId = userOf(ctx.actor);

    const ref = await ctx.trx
      .selectFrom('ludy_hr.timesheet_confirmation')
      .select(['period_id', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.confirmationId)
      .executeTakeFirst();
    if (!ref) throw confirmationNotFound();

    const period = await readPeriodWithSharedLock(ctx.trx, ctx.orgId, ref.legal_entity_id, ref.period_id);
    if (!period) throw periodNotFound();

    if (period.status !== 'published') {
      throw new DomainError(
        'HR_TIMESHEET_PERIOD_NOT_PUBLISHED',
        409,
        'Chỉ có thể xử lý phản hồi khi kỳ chấm công đang mở (trạng thái đã phát hành)',
      );
    }

    const existing = await ctx.trx
      .selectFrom('ludy_hr.timesheet_confirmation')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.confirmationId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing || existing.period_id !== period.id) throw confirmationNotFound();

    const authorityRole = await assertL1Authority(
      ctx.trx,
      ctx.orgId,
      callerUserId,
      { employee_id: existing.employee_id, department_id: existing.department_id },
      ctx.now,
    );

    if (existing.status !== 'disputed') {
      throw new DomainError('HR_TIMESHEET_NOT_DISPUTED', 409, 'Dòng chấm công này không ở trạng thái đang phản hồi');
    }

    if (parsed.expectedDisputedAt !== undefined && !isTimestampMatch(parsed.expectedDisputedAt, existing.disputed_at)) {
      throw new DomainError(
        'HR_TIMESHEET_DISPUTE_STALE',
        409,
        'Nhân viên vừa cập nhật phản hồi mới cho bảng công. Vui lòng tải lại trước khi xử lý',
      );
    }

    const isAdmin = authorityRole === 'owner' || authorityRole === 'admin';
    let freshSnap: MonthlyEmployeeSnapshotMetrics | undefined;
    let empMeta: { display_name: string; user_id: string | null; erased_at: Date | null } | undefined;

    if (isAdmin) {
      empMeta = await ctx.trx
        .selectFrom('ludy_hr.payroll_employee')
        .select(['display_name', 'user_id', 'erased_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.employee_id)
        .executeTakeFirst();
      if (!empMeta || empMeta.erased_at !== null) {
        throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên này đã được xóa, không xử lý được phản hồi');
      }
      const snaps = await computeMonthlyTimesheetSnapshots(ctx.trx, {
        orgId: ctx.orgId,
        legalEntityId: period.legal_entity_id,
        month: period.month,
        employeeIds: [existing.employee_id],
      });
      freshSnap = snaps[0];
    } else {
      const visible = await loadVisibleEmployees(ctx.trx, ctx.orgId, period.legal_entity_id);
      const found = visible.find((v) => v.id === existing.employee_id);
      if (!found) {
        throw new DomainError(
          'HR_EMPLOYEE_NOT_FOUND',
          404,
          'Không tìm thấy nhân viên đang hoạt động để xử lý phản hồi',
        );
      }
      empMeta = { display_name: found.display_name, user_id: null, erased_at: null };
    }

    const nextStatus: HrTimesheetConfirmationStatus = parsed.requireReconfirm ? 'pending' : 'resolved';
    const updated = await ctx.trx
      .updateTable('ludy_hr.timesheet_confirmation')
      .set({
        ...(freshSnap
          ? {
              department_id: freshSnap.departmentId,
              standard_days: freshSnap.standardDays,
              worked_days: freshSnap.workedDays,
              worked_hours: freshSnap.workedHours,
              paid_leave_days: freshSnap.paidLeaveDays,
              unpaid_days: freshSnap.unpaidDays,
              ot_weekday_hours: freshSnap.otWeekdayHours,
              ot_weekend_hours: freshSnap.otWeekendHours,
              ot_holiday_hours: freshSnap.otHolidayHours,
              night_hours: freshSnap.nightHours,
              late_count: freshSnap.lateCount,
              early_leave_count: freshSnap.earlyLeaveCount,
              missing_checkout_count: freshSnap.missingCheckoutCount,
              snapshot_at: ctx.now,
            }
          : {}),
        status: nextStatus,
        confirmed_at: parsed.requireReconfirm ? null : existing.confirmed_at,
        confirmed_by: parsed.requireReconfirm ? null : existing.confirmed_by,
        resolved_at: ctx.now,
        resolved_by: callerUserId,
        resolution_note: parsed.resolutionNote,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    let chatCounts = { queuedChatCount: 0, deduplicatedChatCount: 0, skippedNoOptInCount: 0 };
    // Stage 15 chat_delivery and member_chat_link RLS restrict writes/reads to owner/admin; L1 managers skip chat queuing cleanly.
    if (parsed.notifyEmployee && isAdmin) {
      const recipientUserId = empMeta?.user_id ?? null;
      const disputedStamp = isoTs(existing.disputed_at) ?? 'none';
      chatCounts = await enqueueTimesheetChatNotices(ctx, {
        periodId: period.id,
        month: period.month,
        kind: 'timesheet_dispute_resolved',
        title: `Ludy HR: Phản hồi chấm công tháng ${period.month} đã được xử lý`,
        status: nextStatus,
        targets: [
          {
            userId: recipientUserId,
            dedupeKey: `timesheet_resolve:${existing.id}:${disputedStamp}:${nextStatus}`,
          },
        ],
      });
    }

    const deptMap = updated.department_id
      ? await loadDepartmentNameMap(ctx.trx, ctx.orgId, [updated.department_id])
      : new Map();
    const departmentName = updated.department_id ? (deptMap.get(updated.department_id)?.name ?? null) : null;
    const employeeName =
      empMeta?.display_name ?? `Nhân viên #${updated.employee_id.slice(0, 8)}`;

    ctx.audit({
      confirmationId: updated.id,
      periodId: updated.period_id,
      employeeId: updated.employee_id,
      requireReconfirm: parsed.requireReconfirm,
      nextStatus,
      resolutionNote: auditValue(TIMESHEET_CONFIRMATION, 'resolution_note', parsed.resolutionNote),
      notifyEmployee: parsed.notifyEmployee,
      queuedChatCount: chatCounts.queuedChatCount,
    });

    return zHrTimesheetConfirmationResolveDisputeResult.parse({
      confirmation: toConfirmationView(updated, employeeName, departmentName),
      queuedChatCount: chatCounts.queuedChatCount,
      deduplicatedChatCount: chatCounts.deduplicatedChatCount,
      skippedNoOptInCount: chatCounts.skippedNoOptInCount,
    });
  },
});

async function resolveDepartmentName(
  trx: CommandContext['trx'],
  orgId: string,
  departmentId: string | null,
): Promise<string | null> {
  if (!departmentId) return null;
  const map = await loadDepartmentNameMap(trx, orgId, [departmentId]);
  return map.get(departmentId)?.name ?? null;
}

const SELF_TIMESHEET_JOIN_SELECT = [
  'p.id as p_id',
  'p.legal_entity_id as p_legal_entity_id',
  'p.month as p_month',
  'p.status as p_status',
  'p.deadline_at as p_deadline_at',
  'p.published_at as p_published_at',
  'p.published_by as p_published_by',
  'p.locked_at as p_locked_at',
  'p.locked_by as p_locked_by',
  'p.lock_note as p_lock_note',
  'p.reopened_at as p_reopened_at',
  'p.reopened_by as p_reopened_by',
  'p.reopen_reason as p_reopen_reason',
  'p.created_at as p_created_at',
  'p.updated_at as p_updated_at',
  'tc.id as tc_id',
  'tc.legal_entity_id as tc_legal_entity_id',
  'tc.period_id as tc_period_id',
  'tc.employee_id as tc_employee_id',
  'tc.department_id as tc_department_id',
  'tc.standard_days as tc_standard_days',
  'tc.worked_days as tc_worked_days',
  'tc.worked_hours as tc_worked_hours',
  'tc.paid_leave_days as tc_paid_leave_days',
  'tc.unpaid_days as tc_unpaid_days',
  'tc.ot_weekday_hours as tc_ot_weekday_hours',
  'tc.ot_weekend_hours as tc_ot_weekend_hours',
  'tc.ot_holiday_hours as tc_ot_holiday_hours',
  'tc.night_hours as tc_night_hours',
  'tc.late_count as tc_late_count',
  'tc.early_leave_count as tc_early_leave_count',
  'tc.missing_checkout_count as tc_missing_checkout_count',
  'tc.status as tc_status',
  'tc.confirmed_at as tc_confirmed_at',
  'tc.confirmed_by as tc_confirmed_by',
  'tc.disputed_at as tc_disputed_at',
  'tc.dispute_reason as tc_dispute_reason',
  'tc.correction_id as tc_correction_id',
  'tc.resolved_at as tc_resolved_at',
  'tc.resolved_by as tc_resolved_by',
  'tc.resolution_note as tc_resolution_note',
  'tc.snapshot_at as tc_snapshot_at',
  'tc.updated_at as tc_updated_at',
] as const;

type SelfTimesheetJoinedRow = {
  p_id: string;
  p_legal_entity_id: string;
  p_month: string;
  p_status: HrTimesheetPeriodStatus;
  p_deadline_at: Date | string | null;
  p_published_at: Date | string | null;
  p_published_by: string | null;
  p_locked_at: Date | string | null;
  p_locked_by: string | null;
  p_lock_note: string | null;
  p_reopened_at: Date | string | null;
  p_reopened_by: string | null;
  p_reopen_reason: string | null;
  p_created_at: Date | string;
  p_updated_at: Date | string;
  tc_id: string;
  tc_legal_entity_id: string;
  tc_period_id: string;
  tc_employee_id: string;
  tc_department_id: string | null;
  tc_standard_days: string;
  tc_worked_days: string;
  tc_worked_hours: string;
  tc_paid_leave_days: string;
  tc_unpaid_days: string;
  tc_ot_weekday_hours: string;
  tc_ot_weekend_hours: string;
  tc_ot_holiday_hours: string;
  tc_night_hours: string;
  tc_late_count: number;
  tc_early_leave_count: number;
  tc_missing_checkout_count: number;
  tc_status: HrTimesheetConfirmationStatus;
  tc_confirmed_at: Date | string | null;
  tc_confirmed_by: string | null;
  tc_disputed_at: Date | string | null;
  tc_dispute_reason: string | null;
  tc_correction_id: string | null;
  tc_resolved_at: Date | string | null;
  tc_resolved_by: string | null;
  tc_resolution_note: string | null;
  tc_snapshot_at: Date | string;
  tc_updated_at: Date | string;
};

function selectSelfTimesheetBase(
  trx: CommandContext['trx'],
  orgId: string,
  emp: { id: string; legal_entity_id: string },
) {
  return trx
    .selectFrom('ludy_hr.timesheet_confirmation as tc')
    .innerJoin('ludy_hr.timesheet_period as p', (j) =>
      j
        .onRef('p.org_id', '=', 'tc.org_id')
        .onRef('p.legal_entity_id', '=', 'tc.legal_entity_id')
        .onRef('p.id', '=', 'tc.period_id'),
    )
    .select([...SELF_TIMESHEET_JOIN_SELECT])
    .where('tc.org_id', '=', orgId)
    .where('tc.legal_entity_id', '=', emp.legal_entity_id)
    .where('tc.employee_id', '=', emp.id)
    .where('p.status', 'in', ['published', 'locked']);
}

function mapJoinedSelfTimesheetRow(
  r: SelfTimesheetJoinedRow,
  employeeName: string,
  departmentName: string | null,
): HrSelfTimesheetItem {
  return {
    period: toPeriodView({
      id: r.p_id,
      legal_entity_id: r.p_legal_entity_id,
      month: r.p_month,
      status: r.p_status,
      deadline_at: r.p_deadline_at,
      published_at: r.p_published_at,
      published_by: r.p_published_by,
      locked_at: r.p_locked_at,
      locked_by: r.p_locked_by,
      lock_note: r.p_lock_note,
      reopened_at: r.p_reopened_at,
      reopened_by: r.p_reopened_by,
      reopen_reason: r.p_reopen_reason,
      created_at: r.p_created_at,
      updated_at: r.p_updated_at,
    }),
    confirmation: toConfirmationView(
      {
        id: r.tc_id,
        legal_entity_id: r.tc_legal_entity_id,
        period_id: r.tc_period_id,
        employee_id: r.tc_employee_id,
        department_id: r.tc_department_id,
        standard_days: r.tc_standard_days,
        worked_days: r.tc_worked_days,
        worked_hours: r.tc_worked_hours,
        paid_leave_days: r.tc_paid_leave_days,
        unpaid_days: r.tc_unpaid_days,
        ot_weekday_hours: r.tc_ot_weekday_hours,
        ot_weekend_hours: r.tc_ot_weekend_hours,
        ot_holiday_hours: r.tc_ot_holiday_hours,
        night_hours: r.tc_night_hours,
        late_count: r.tc_late_count,
        early_leave_count: r.tc_early_leave_count,
        missing_checkout_count: r.tc_missing_checkout_count,
        status: r.tc_status,
        confirmed_at: r.tc_confirmed_at,
        confirmed_by: r.tc_confirmed_by,
        disputed_at: r.tc_disputed_at,
        dispute_reason: r.tc_dispute_reason,
        correction_id: r.tc_correction_id,
        resolved_at: r.tc_resolved_at,
        resolved_by: r.tc_resolved_by,
        resolution_note: r.tc_resolution_note,
        snapshot_at: r.tc_snapshot_at,
        updated_at: r.tc_updated_at,
      },
      employeeName,
      departmentName,
    ),
  };
}

export const selfTimesheetList = defineQuery({
  name: 'hr.self.timesheet.list',
  input: zHrSelfTimesheetList,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input: HrSelfTimesheetList): Promise<HrSelfTimesheetListResult> => {
    const parsed = zHrSelfTimesheetList.parse(input);
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) {
      return zHrSelfTimesheetListResult.parse({ employeeId: null, items: [] });
    }

    let q = selectSelfTimesheetBase(ctx.trx, ctx.orgId, emp);
    if (parsed.month !== undefined) {
      q = q.where('p.month', '=', parsed.month);
    }

    const rows = await q.orderBy('p.month', 'desc').orderBy('p.id', 'desc').limit(parsed.limit).execute();
    const deptIds = [
      ...new Set(rows.map((r) => r.tc_department_id).filter((id): id is string => id !== null)),
    ];
    const deptMap = await loadDepartmentNameMap(ctx.trx, ctx.orgId, deptIds);

    const items = rows.map((r) =>
      mapJoinedSelfTimesheetRow(
        r,
        emp.display_name,
        r.tc_department_id ? (deptMap.get(r.tc_department_id)?.name ?? null) : null,
      ),
    );

    return zHrSelfTimesheetListResult.parse({
      employeeId: emp.id,
      items,
    });
  },
});

export const selfTimesheetGet = defineQuery({
  name: 'hr.self.timesheet.get',
  input: zHrSelfTimesheetGet,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input: HrSelfTimesheetGet): Promise<HrSelfTimesheetItem> => {
    const parsed = zHrSelfTimesheetGet.parse(input);
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    let q = selectSelfTimesheetBase(ctx.trx, ctx.orgId, emp);
    if (parsed.confirmationId !== undefined) q = q.where('tc.id', '=', parsed.confirmationId);
    if (parsed.periodId !== undefined) q = q.where('p.id', '=', parsed.periodId);
    if (parsed.month !== undefined) q = q.where('p.month', '=', parsed.month);

    const r = await q.executeTakeFirst();
    if (!r) throw confirmationNotFound();

    const deptName = await resolveDepartmentName(ctx.trx, ctx.orgId, r.tc_department_id);
    return zHrSelfTimesheetItem.parse(mapJoinedSelfTimesheetRow(r, emp.display_name, deptName));
  },
});

async function loadPublishedConfirmationForSelfAction(
  ctx: CommandContext,
  confirmationId: string,
  inactiveMessage: string,
  notPublishedMessage: string,
) {
  const callerUserId = userOf(ctx.actor);
  const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
  if (!emp) throw selfNotLinked();
  if (emp.status !== 'active') {
    throw new DomainError('HR_TIMESHEET_EMPLOYEE_INACTIVE', 409, inactiveMessage);
  }

  // Resolve period_id non-locking first, then take shared period advisory lock before confirmation FOR UPDATE
  // so employees/L1 managers never trigger admin-only timesheet_period_update RLS via FOR SHARE while still
  // matching publish/lock/reopen lock order and preventing 40P01 deadlocks.
  const ref = await ctx.trx
    .selectFrom('ludy_hr.timesheet_confirmation')
    .select(['period_id', 'employee_id', 'legal_entity_id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', confirmationId)
    .executeTakeFirst();
  if (!ref || ref.employee_id !== emp.id || ref.legal_entity_id !== emp.legal_entity_id) {
    throw confirmationNotFound();
  }

  const period = await readPeriodWithSharedLock(ctx.trx, ctx.orgId, ref.legal_entity_id, ref.period_id);
  if (!period) throw periodNotFound();

  if (period.status !== 'published') {
    throw new DomainError('HR_TIMESHEET_PERIOD_NOT_PUBLISHED', 409, notPublishedMessage);
  }

  const existing = await ctx.trx
    .selectFrom('ludy_hr.timesheet_confirmation')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', confirmationId)
    .forUpdate()
    .executeTakeFirst();
  if (
    !existing ||
    existing.employee_id !== emp.id ||
    existing.legal_entity_id !== emp.legal_entity_id ||
    existing.period_id !== period.id
  ) {
    throw confirmationNotFound();
  }

  return { callerUserId, emp, period, existing };
}

export const selfTimesheetConfirm = defineCommand({
  name: 'hr.self.timesheet.confirm',
  input: zHrSelfTimesheetConfirm,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input) => ({ type: 'hr.timesheet_confirmation', id: input.confirmationId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'timesheet_confirmation', [
      'status',
      'confirmed_at',
      'confirmed_by',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrSelfTimesheetConfirm): Promise<HrSelfTimesheetItem> => {
    const parsed = zHrSelfTimesheetConfirm.parse(input);
    const { callerUserId, emp, period, existing } = await loadPublishedConfirmationForSelfAction(
      ctx,
      parsed.confirmationId,
      'Chỉ nhân viên đang làm việc mới có thể xác nhận bảng công',
      'Chỉ có thể xác nhận bảng công khi kỳ công đang mở xác nhận',
    );

    if (parsed.expectedSnapshotAt !== undefined && !isTimestampMatch(parsed.expectedSnapshotAt, existing.snapshot_at)) {
      throw new DomainError(
        'HR_TIMESHEET_SNAPSHOT_STALE',
        409,
        'Số liệu bảng công vừa được cập nhật mới. Vui lòng tải lại bảng công trước khi xác nhận',
      );
    }

    if (existing.status === 'confirmed') {
      const deptName = await resolveDepartmentName(ctx.trx, ctx.orgId, existing.department_id);
      ctx.audit({
        confirmationId: existing.id,
        periodId: period.id,
        employeeId: emp.id,
        month: period.month,
        status: 'confirmed',
        idempotent: true,
      });
      return zHrSelfTimesheetItem.parse({
        period: toPeriodView(period),
        confirmation: toConfirmationView(existing, emp.display_name, deptName),
      });
    }

    if (existing.status === 'disputed') {
      throw new DomainError(
        'HR_TIMESHEET_DISPUTE_PENDING_RESOLUTION',
        409,
        'Phản hồi sai lệch bảng công đang chờ quản lý xử lý, chưa thể xác nhận',
      );
    }

    const updated = await ctx.trx
      .updateTable('ludy_hr.timesheet_confirmation')
      .set({
        status: 'confirmed',
        confirmed_at: ctx.now,
        confirmed_by: callerUserId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    const deptName = await resolveDepartmentName(ctx.trx, ctx.orgId, updated.department_id);
    ctx.audit({
      confirmationId: updated.id,
      periodId: period.id,
      employeeId: emp.id,
      month: period.month,
      status: 'confirmed',
    });

    return zHrSelfTimesheetItem.parse({
      period: toPeriodView(period),
      confirmation: toConfirmationView(updated, emp.display_name, deptName),
    });
  },
});

export const selfTimesheetDispute = defineCommand({
  name: 'hr.self.timesheet.dispute',
  input: zHrSelfTimesheetDispute,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input) => ({ type: 'hr.timesheet_confirmation', id: input.confirmationId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'timesheet_confirmation', [
      'status',
      'disputed_at',
      'dispute_reason',
      'correction_id',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrSelfTimesheetDispute): Promise<HrSelfTimesheetItem> => {
    const parsed = zHrSelfTimesheetDispute.parse(input);
    const { emp, period, existing } = await loadPublishedConfirmationForSelfAction(
      ctx,
      parsed.confirmationId,
      'Chỉ nhân viên đang làm việc mới có thể gửi phản hồi bảng công',
      'Chỉ có thể gửi phản hồi sai lệch khi kỳ công đang mở xác nhận',
    );

    if (existing.status === 'confirmed') {
      throw new DomainError(
        'HR_TIMESHEET_ALREADY_CONFIRMED',
        409,
        'Bạn đã xác nhận bảng công tháng này trước đó',
      );
    }
    if (existing.status === 'disputed') {
      throw new DomainError(
        'HR_TIMESHEET_ALREADY_DISPUTED',
        409,
        'Phản hồi sai lệch bảng công của bạn đang chờ quản lý xử lý',
      );
    }

    if (parsed.correctionId !== undefined && parsed.correctionId !== null) {
      const correction = await ctx.trx
        .selectFrom('ludy_hr.attendance_correction_request')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', parsed.correctionId)
        .where('legal_entity_id', '=', emp.legal_entity_id)
        .where('employee_id', '=', emp.id)
        .executeTakeFirst();
      if (!correction) {
        throw new DomainError(
          'HR_TIMESHEET_CORRECTION_NOT_FOUND',
          404,
          'Không tìm thấy đơn giải trình chấm công thuộc hồ sơ của bạn để liên kết',
        );
      }
    }

    const updated = await ctx.trx
      .updateTable('ludy_hr.timesheet_confirmation')
      .set({
        status: 'disputed',
        disputed_at: ctx.now,
        dispute_reason: parsed.reason,
        correction_id: parsed.correctionId ?? null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    const deptName = await resolveDepartmentName(ctx.trx, ctx.orgId, updated.department_id);
    // PDPL rule: never log free-text dispute notes in audit_event detail.
    ctx.audit({
      confirmationId: updated.id,
      periodId: period.id,
      employeeId: emp.id,
      month: period.month,
      status: 'disputed',
      hasCorrectionLink: Boolean(updated.correction_id),
    });

    return zHrSelfTimesheetItem.parse({
      period: toPeriodView(period),
      confirmation: toConfirmationView(updated, emp.display_name, deptName),
    });
  },
});

export const hrTimesheetSignoffCommands = [
  timesheetPeriodPublish,
  timesheetPeriodLock,
  timesheetPeriodReopen,
  timesheetConfirmationResolveDispute,
  selfTimesheetConfirm,
  selfTimesheetDispute,
] as const;

export const hrTimesheetSignoffQueries = [timesheetPeriodGet, selfTimesheetList, selfTimesheetGet] as const;
