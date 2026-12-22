// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 18 S18-1 (#7864): Weekly shift roster copy (1..4 weeks, conflict/leave/trip/holiday skipping)
// and roster publish workflow with optional PDPL-safe link-only Chat / Zalo OA notifications.
import { sql } from 'kysely';
import {
  buildHrDeepLinkPath,
  isEffectiveHoliday,
  tableWrite,
  validateHrChatSummaryMeta,
  zHrShiftRosterCopyWeek,
  zHrShiftRosterCopyWeekResult,
  zHrShiftRosterPublish,
  zHrShiftRosterPublishResult,
  type HrOtCapWarning,
  type HrShiftCopySkippedReasons,
  type HrShiftRosterCopyWeek,
  type HrShiftRosterCopyWeekResult,
  type HrShiftRosterPublish,
  type HrShiftRosterPublishResult,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { DomainError, defineCommand } from '@ludy/kernel-runtime';
import { resolveWorkLocation, userOf } from './employees.ts';
import { loadHolidayOverrides, orgIncludeVietnamHolidays } from './holidays.ts';
import { STAFF_ROLES } from './leave-requests.ts';
import { hrManifest } from './manifest.ts';
import {
  deduplicateOtCapWarnings,
  evaluateLaborCodeArt107Caps,
  loadActiveOvertimeTotalsByEmployees,
  loadOrgAnnualOvertimeCap,
  shiftTemplateNetHours,
} from './overtime-caps.ts';
import {
  DAY_MS,
  addDaysLocalDate,
  isoDateOnly,
  loadUnavailableSpans,
  loadVisibleEmployees,
  resolveManagerScope,
} from './shifts.ts';

function diffLocalDays(fromDate: string, toDate: string): number {
  const [fy, fm, fd] = fromDate.split('-').map(Number);
  const [ty, tm, td] = toDate.split('-').map(Number);
  return Math.round((Date.UTC(ty!, tm! - 1, td!) - Date.UTC(fy!, fm! - 1, fd!)) / DAY_MS);
}

export const shiftRosterCopyWeek = defineCommand({
  name: 'hr.shift.roster.copy_week',
  input: zHrShiftRosterCopyWeek,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: HrShiftRosterCopyWeek) =>
    input.departmentId
      ? { type: 'hr.shift_assignment', id: input.departmentId }
      : input.legalEntityId
        ? { type: 'hr.shift_assignment', id: input.legalEntityId }
        : null,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'shift_assignment', [
      'org_id',
      'legal_entity_id',
      'employee_id',
      'department_id',
      'work_location_id',
      'shift_template_id',
      'work_date',
      'note',
      'publish_status',
      'published_at',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrShiftRosterCopyWeek): Promise<HrShiftRosterCopyWeekResult> => {
    const parsed = zHrShiftRosterCopyWeek.parse(input);
    const { callerUserId, isAdmin, legalEntityId, managedDeptIds, managedLocationIds } = await resolveManagerScope(
      ctx,
      parsed.legalEntityId,
      parsed.departmentId,
      { allowLocationManagers: true, requestedWorkLocationId: parsed.workLocationId },
    );

    if (parsed.workLocationId) {
      await resolveWorkLocation(ctx.trx, ctx.orgId, parsed.workLocationId, legalEntityId);
    }

    const deptList = [...managedDeptIds];
    const locList = [...managedLocationIds];

    const sourceWeekEnd = addDaysLocalDate(parsed.sourceWeekStart, 6);
    const createdWeeks = Array.from({ length: parsed.repeatWeeks }, (_, idx) =>
      addDaysLocalDate(parsed.targetWeekStart, idx * 7),
    );
    const minTargetDate = createdWeeks[0]!;
    const maxTargetDate = addDaysLocalDate(createdWeeks[createdWeeks.length - 1]!, 6);

    const skippedReasons: HrShiftCopySkippedReasons = {
      existingAssignment: 0,
      inactiveEmployee: 0,
      archivedTemplate: 0,
      approvedLeave: 0,
      approvedTrip: 0,
      publicHoliday: 0,
    };

    await sql`
      SELECT pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(${`hr.shift.copy:${ctx.orgId}:${legalEntityId}`}, 0)
      )
    `.execute(ctx.trx);

    let sourceQ = ctx.trx
      .selectFrom('ludy_hr.shift_assignment')
      .select(['id', 'employee_id', 'department_id', 'work_location_id', 'shift_template_id', 'work_date', 'note'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('work_date', '>=', parsed.sourceWeekStart)
      .where('work_date', '<=', sourceWeekEnd)
      .orderBy('work_date', 'asc')
      .orderBy('employee_id', 'asc');
    if (parsed.departmentId) {
      sourceQ = sourceQ.where('department_id', '=', parsed.departmentId);
    }
    if (parsed.workLocationId) {
      sourceQ = sourceQ.where('work_location_id', '=', parsed.workLocationId);
    }
    if (!isAdmin && !parsed.departmentId && !parsed.workLocationId) {
      if (deptList.length > 0 && locList.length > 0) {
        sourceQ = sourceQ.where((eb) =>
          eb.or([eb('department_id', 'in', deptList), eb('work_location_id', 'in', locList)]),
        );
      } else if (deptList.length > 0) {
        sourceQ = sourceQ.where('department_id', 'in', deptList);
      } else {
        sourceQ = sourceQ.where('work_location_id', 'in', locList);
      }
    }
    const sourceRows = await sourceQ.execute();

    if (sourceRows.length === 0) {
      ctx.audit({
        legalEntityId,
        sourceWeekStart: parsed.sourceWeekStart,
        targetWeekStart: parsed.targetWeekStart,
        repeatWeeks: parsed.repeatWeeks,
        publishStatus: parsed.publishStatus,
        createdCount: 0,
        skippedCount: 0,
      });
      return zHrShiftRosterCopyWeekResult.parse({
        legalEntityId,
        sourceWeekStart: parsed.sourceWeekStart,
        createdWeeks,
        createdCount: 0,
        skippedCount: 0,
        skippedReasons,
        otCapWarnings: [],
      });
    }

    const sourceEmpIds = [...new Set(sourceRows.map((r) => r.employee_id))].sort();
    const activeEmpDeptMap = new Map<string, string | null>();
    for (const empId of sourceEmpIds) {
      const { rows } = await sql<{
        id: string;
        department_id: string | null;
        status: string;
        is_erased: boolean;
      }>`
        SELECT id, department_id, status, is_erased
          FROM ludy_hr.lock_shift_employee_active(${ctx.orgId}::uuid, ${empId}::uuid)
      `.execute(ctx.trx);
      const emp = rows[0];
      if (!emp || emp.is_erased || emp.status !== 'active') continue;
      if (!isAdmin && managedLocationIds.size === 0 && (!emp.department_id || !managedDeptIds.has(emp.department_id))) continue;
      if (parsed.departmentId && emp.department_id !== parsed.departmentId) continue;
      activeEmpDeptMap.set(emp.id, emp.department_id);
    }

    const sourceLocIds = [...new Set(sourceRows.map((r) => r.work_location_id).filter((id): id is string => id !== null))];
    const activeLocRows =
      sourceLocIds.length > 0
        ? await ctx.trx
            .selectFrom('ludy_hr.work_location')
            .select(['id'])
            .where('org_id', '=', ctx.orgId)
            .where('legal_entity_id', '=', legalEntityId)
            .where('id', 'in', sourceLocIds)
            .where('archived_at', 'is', null)
            .execute()
        : [];
    const activeLocIds = new Set(activeLocRows.map((l) => l.id));

    const sourceTplIds = [...new Set(sourceRows.map((r) => r.shift_template_id))];
    const [tplRows, existingTargetRows, unavailRows, holidayOverrides, includeVietnamDefaults] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_hr.shift_template')
        .select(['id', 'archived_at', 'start_minute', 'end_minute', 'break_minutes', 'crosses_midnight'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('id', 'in', sourceTplIds)
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.shift_assignment')
        .select(['employee_id', 'work_date'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('work_date', '>=', minTargetDate)
        .where('work_date', '<=', maxTargetDate)
        .execute(),
      loadUnavailableSpans(ctx.trx, ctx.orgId, legalEntityId, minTargetDate, maxTargetDate),
      loadHolidayOverrides(ctx.trx, ctx.orgId, legalEntityId, minTargetDate, maxTargetDate),
      orgIncludeVietnamHolidays(ctx.trx, ctx.orgId),
    ]);

    const activeTplIds = new Set(tplRows.filter((t) => t.archived_at === null).map((t) => t.id));
    const tplById = new Map(tplRows.map((t) => [t.id, t]));
    const occupiedCells = new Set(existingTargetRows.map((r) => `${r.employee_id}:${isoDateOnly(r.work_date)}`));

    const unavailByEmp = new Map<string, Array<{ source: 'leave' | 'trip'; startOn: string; endOn: string }>>();
    for (const u of unavailRows) {
      const list = unavailByEmp.get(u.employee_id) ?? [];
      list.push({
        source: u.source === 'trip' ? 'trip' : 'leave',
        startOn: isoDateOnly(u.start_on),
        endOn: isoDateOnly(u.end_on),
      });
      unavailByEmp.set(u.employee_id, list);
    }

    const toInsert: Array<{
      org_id: string;
      legal_entity_id: string;
      employee_id: string;
      department_id: string | null;
      work_location_id: string | null;
      shift_template_id: string;
      work_date: string;
      note: string | null;
      publish_status: 'draft' | 'published';
      published_at: Date | null;
      created_by: string;
      created_at: Date;
      updated_at: Date;
    }> = [];

    for (const weekMonday of createdWeeks) {
      for (const src of sourceRows) {
        const offset = diffLocalDays(parsed.sourceWeekStart, isoDateOnly(src.work_date));
        const targetDate = addDaysLocalDate(weekMonday, offset);

        if (!activeTplIds.has(src.shift_template_id)) {
          skippedReasons.archivedTemplate += 1;
          continue;
        }
        if (!activeEmpDeptMap.has(src.employee_id)) {
          skippedReasons.inactiveEmployee += 1;
          continue;
        }
        const empDeptId = activeEmpDeptMap.get(src.employee_id) ?? null;
        const rawTargetLocId = parsed.workLocationId ?? src.work_location_id;
        const targetLocId = rawTargetLocId !== null && activeLocIds.has(rawTargetLocId) ? rawTargetLocId : null;
        if (!isAdmin) {
          const okDept = empDeptId !== null && managedDeptIds.has(empDeptId);
          const okLoc = targetLocId !== null && managedLocationIds.has(targetLocId);
          if (!okDept && !okLoc) {
            continue;
          }
        }
        const cellKey = `${src.employee_id}:${targetDate}`;
        if (occupiedCells.has(cellKey)) {
          skippedReasons.existingAssignment += 1;
          continue;
        }
        const empUnavail = unavailByEmp.get(src.employee_id)?.find(
          (u) => targetDate >= u.startOn && targetDate <= u.endOn,
        );
        if (empUnavail) {
          if (empUnavail.source === 'leave') skippedReasons.approvedLeave += 1;
          else skippedReasons.approvedTrip += 1;
          continue;
        }
        if (isEffectiveHoliday(targetDate, holidayOverrides, includeVietnamDefaults)) {
          skippedReasons.publicHoliday += 1;
          continue;
        }

        occupiedCells.add(cellKey);
        toInsert.push({
          org_id: ctx.orgId,
          legal_entity_id: legalEntityId,
          employee_id: src.employee_id,
          department_id: empDeptId,
          work_location_id: targetLocId,
          shift_template_id: src.shift_template_id,
          work_date: targetDate,
          note: src.note,
          publish_status: parsed.publishStatus,
          published_at: parsed.publishStatus === 'published' ? ctx.now : null,
          created_by: callerUserId,
          created_at: ctx.now,
          updated_at: ctx.now,
        });
      }
    }

    let createdCount = 0;
    const insertedAssignments: Array<{ employee_id: string; work_date: Date | string; shift_template_id: string }> = [];
    const CHUNK_SIZE = 500;
    for (let i = 0; i < toInsert.length; i += CHUNK_SIZE) {
      const chunk = toInsert.slice(i, i + CHUNK_SIZE);
      const inserted = await ctx.trx
        .insertInto('ludy_hr.shift_assignment')
        .values(chunk)
        .onConflict((oc) => oc.constraint('shift_assignment_entity_emp_date_uq').doNothing())
        .returning(['id', 'employee_id', 'work_date', 'shift_template_id'])
        .execute();
      createdCount += inserted.length;
      insertedAssignments.push(...inserted);
      if (inserted.length < chunk.length) {
        skippedReasons.existingAssignment += chunk.length - inserted.length;
      }
    }

    const rawOtWarnings: HrOtCapWarning[] = [];
    if (insertedAssignments.length > 0) {
      const empIds = [...new Set(insertedAssignments.map((r) => r.employee_id))];
      const years = [...new Set(insertedAssignments.map((r) => isoDateOnly(r.work_date).slice(0, 4)))];
      const [annualCapHours, otAcc] = await Promise.all([
        loadOrgAnnualOvertimeCap(ctx.trx, ctx.orgId),
        loadActiveOvertimeTotalsByEmployees(ctx.trx, ctx.orgId, empIds, years),
      ]);
      for (const row of insertedAssignments) {
        const tpl = tplById.get(row.shift_template_id);
        if (!tpl) continue;
        const wd = isoDateOnly(row.work_date);
        const capEval = evaluateLaborCodeArt107Caps({
          normalShiftHoursToday: shiftTemplateNetHours(tpl),
          existingDailyOtHours: otAcc.dayHours.get(`${row.employee_id}:${wd}`) ?? money(0),
          existingMonthlyOtHours: otAcc.monthHours.get(`${row.employee_id}:${wd.slice(0, 7)}`) ?? money(0),
          existingAnnualOtHours: otAcc.yearHours.get(`${row.employee_id}:${wd.slice(0, 4)}`) ?? money(0),
          annualCapHours,
        });
        if (capEval.warnings.length > 0) {
          rawOtWarnings.push(...capEval.warnings);
        }
      }
    }
    const otCapWarnings = deduplicateOtCapWarnings(rawOtWarnings);

    const skippedCount =
      skippedReasons.existingAssignment +
      skippedReasons.inactiveEmployee +
      skippedReasons.archivedTemplate +
      skippedReasons.approvedLeave +
      skippedReasons.approvedTrip +
      skippedReasons.publicHoliday;

    ctx.audit({
      legalEntityId,
      sourceWeekStart: parsed.sourceWeekStart,
      targetWeekStart: parsed.targetWeekStart,
      repeatWeeks: parsed.repeatWeeks,
      publishStatus: parsed.publishStatus,
      createdCount,
      skippedCount,
    });

    return zHrShiftRosterCopyWeekResult.parse({
      legalEntityId,
      sourceWeekStart: parsed.sourceWeekStart,
      createdWeeks,
      createdCount,
      skippedCount,
      skippedReasons,
      otCapWarnings,
    });
  },
});

export const shiftRosterPublish = defineCommand({
  name: 'hr.shift.roster.publish',
  input: zHrShiftRosterPublish,
  risk: 'R2',
  sideEffect: 'external',
  access: STAFF_ROLES,
  target: (input: HrShiftRosterPublish) =>
    input.departmentId
      ? { type: 'hr.shift_assignment', id: input.departmentId }
      : input.legalEntityId
        ? { type: 'hr.shift_assignment', id: input.legalEntityId }
        : null,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'shift_assignment', ['publish_status', 'published_at', 'updated_at']),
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
  handler: async (ctx, input: HrShiftRosterPublish): Promise<HrShiftRosterPublishResult> => {
    userOf(ctx.actor);
    const parsed = zHrShiftRosterPublish.parse(input);
    const { isAdmin, legalEntityId, managedDeptIds, managedLocationIds } = await resolveManagerScope(
      ctx,
      parsed.legalEntityId,
      parsed.departmentId,
      { allowLocationManagers: true, requestedWorkLocationId: parsed.workLocationId },
    );

    if (parsed.notifyChat && !isAdmin) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ chủ sở hữu hoặc quản trị viên mới được gửi thông báo lịch ca qua Chat / Zalo OA',
      );
    }

    const weekEnd = addDaysLocalDate(parsed.weekStart, 6);
    const deptList = [...managedDeptIds];
    const locList = [...managedLocationIds];

    await sql`
      SELECT pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(${`hr.shift.publish:${ctx.orgId}:${legalEntityId}:${parsed.weekStart}`}, 0)
      )
    `.execute(ctx.trx);

    let weekQ = ctx.trx
      .selectFrom('ludy_hr.shift_assignment')
      .select(['id', 'employee_id', 'publish_status'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('work_date', '>=', parsed.weekStart)
      .where('work_date', '<=', weekEnd);
    if (parsed.departmentId) {
      weekQ = weekQ.where('department_id', '=', parsed.departmentId);
    }
    if (parsed.workLocationId) {
      weekQ = weekQ.where('work_location_id', '=', parsed.workLocationId);
    }
    if (!isAdmin && !parsed.departmentId && !parsed.workLocationId) {
      if (deptList.length > 0 && locList.length > 0) {
        weekQ = weekQ.where((eb) =>
          eb.or([eb('department_id', 'in', deptList), eb('work_location_id', 'in', locList)]),
        );
      } else if (deptList.length > 0) {
        weekQ = weekQ.where('department_id', 'in', deptList);
      } else {
        weekQ = weekQ.where('work_location_id', 'in', locList);
      }
    }

    const [weekRows, visibleEmps] = await Promise.all([
      weekQ.execute(),
      loadVisibleEmployees(ctx.trx, ctx.orgId, legalEntityId),
    ]);

    const activeEmpIds = new Set(visibleEmps.map((e) => e.id));
    const draftIdsToPublish = weekRows
      .filter((r) => r.publish_status === 'draft' && activeEmpIds.has(r.employee_id))
      .map((r) => r.id);
    const alreadyPublishedRows = weekRows.filter((r) => r.publish_status === 'published');
    const alreadyPublishedCount = alreadyPublishedRows.length;

    let updatedRows: Array<{ id: string; employee_id: string }> = [];
    if (draftIdsToPublish.length > 0) {
      updatedRows = await ctx.trx
        .updateTable('ludy_hr.shift_assignment')
        .set({
          publish_status: 'published',
          published_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('id', 'in', draftIdsToPublish)
        .where('publish_status', '=', 'draft')
        .returning(['id', 'employee_id'])
        .execute();
    }

    const publishedCount = updatedRows.length;
    if (publishedCount > 0 || (parsed.notifyChat && alreadyPublishedCount > 0)) {
      await ctx.emit('hr.shift.published', {
        legalEntityId,
        weekStart: parsed.weekStart,
        departmentId: parsed.departmentId ?? null,
      });
    }
    let queuedChatCount = 0;
    let deduplicatedChatCount = 0;
    let skippedNoOptInCount = 0;

    if (parsed.notifyChat) {
      const publishedEmpIdSet = new Set<string>([
        ...alreadyPublishedRows.filter((r) => activeEmpIds.has(r.employee_id)).map((r) => r.employee_id),
        ...updatedRows.map((r) => r.employee_id),
      ]);
      const targetEmpIds = [...publishedEmpIdSet].sort();
      const totalPublishedInWeek = publishedCount + alreadyPublishedCount;

      if (targetEmpIds.length > 0 && totalPublishedInWeek > 0) {
        const [tenant, empUserRows, standingChannels] = await Promise.all([
          ctx.trx
            .selectFrom('ludy_kernel.tenant')
            .select(['slug'])
            .where('org_id', '=', ctx.orgId)
            .executeTakeFirst(),
          ctx.trx
            .selectFrom('ludy_hr.payroll_employee')
            .select(['id', 'user_id'])
            .where('org_id', '=', ctx.orgId)
            .where('legal_entity_id', '=', legalEntityId)
            .where('id', 'in', targetEmpIds)
            .where('erased_at', 'is', null)
            .where('status', '=', 'active')
            .execute(),
          ctx.trx
            .selectFrom('ludy_hr.chat_channel as c')
            .innerJoin('ludy_kernel.tenant_member as tm', (j) =>
              j.onRef('tm.org_id', '=', 'c.org_id').onRef('tm.user_id', '=', 'c.saved_by'),
            )
            .select(['c.id', 'c.kind'])
            .where('c.org_id', '=', ctx.orgId)
            .where('c.enabled', '=', true)
            .where('tm.role', 'in', ['owner', 'admin'])
            .orderBy('c.created_at', 'asc')
            .orderBy('c.id', 'asc')
            .execute(),
        ]);

        const deepLinkPath = buildHrDeepLinkPath(tenant?.slug, '/hr/my');
        if (!deepLinkPath) {
          throw new DomainError('HR_CHAT_DEEP_LINK_INVALID', 422, 'Đường dẫn thông báo HR không hợp lệ');
        }

        const metaResult = validateHrChatSummaryMeta({
          event: 'shift_roster_published',
          kind: 'shift_roster_published',
          period: `${parsed.weekStart}..${weekEnd}`,
          status: 'published',
          count: Math.min(totalPublishedInWeek, 10_000),
          title: 'Ludy HR: Lịch phân ca tuần mới đã được phát hành',
        });
        if (!metaResult.ok) {
          throw new DomainError(metaResult.code, 422, metaResult.message);
        }
        const serializedMeta = JSON.stringify(metaResult.value);

        const personalChannelIds = standingChannels
          .filter((c) => c.kind === 'telegram' || c.kind === 'zalo_oa')
          .map((c) => c.id);
        const slackChannel =
          standingChannels.find((c) => c.kind === 'slack') ??
          standingChannels.find((c) => c.kind === 'ludy_messenger') ??
          null;

        const candidateUserIds = [
          ...new Set(empUserRows.map((e) => e.user_id).filter((id): id is string => id !== null)),
        ];

        const activeStaffMembers =
          candidateUserIds.length > 0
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
          recipient_user_id: string | null;
          kind: string;
          dedupe_key: string;
          deep_link_path: string;
          summary_meta: string;
          status: 'queued';
        }> = [];

        let optedInPersonalCount = 0;
        for (const emp of empUserRows) {
          if (!emp.user_id || !activeUserSet.has(emp.user_id)) continue;
          const channelId = linkByUser.get(emp.user_id);
          if (!channelId) continue;
          optedInPersonalCount += 1;
          deliveries.push({
            org_id: ctx.orgId,
            channel_id: channelId,
            recipient_user_id: emp.user_id,
            kind: 'shift_roster_published',
            dedupe_key: `shift_pub:${legalEntityId}:${parsed.weekStart}:${parsed.departmentId ?? 'all'}:${emp.id}`,
            deep_link_path: deepLinkPath,
            summary_meta: serializedMeta,
            status: 'queued',
          });
        }

        if (slackChannel) {
          deliveries.push({
            org_id: ctx.orgId,
            channel_id: slackChannel.id,
            recipient_user_id: null,
            kind: 'shift_roster_published',
            dedupe_key: `shift_pub_org:${legalEntityId}:${parsed.weekStart}:${parsed.departmentId ?? 'all'}:${slackChannel.id}`,
            deep_link_path: deepLinkPath,
            summary_meta: serializedMeta,
            status: 'queued',
          });
        }

        skippedNoOptInCount = Math.max(0, targetEmpIds.length - optedInPersonalCount);

        if (deliveries.length > 0) {
          const inserted = await ctx.trx
            .insertInto('ludy_hr.chat_delivery')
            .values(deliveries)
            .onConflict((oc) => oc.constraint('chat_delivery_dedupe_uq').doNothing())
            .returning(['id'])
            .execute();
          queuedChatCount = inserted.length;
          deduplicatedChatCount = deliveries.length - queuedChatCount;
        }
      }
    }

    ctx.audit({
      legalEntityId,
      weekStart: parsed.weekStart,
      departmentId: parsed.departmentId ?? null,
      publishedCount,
      alreadyPublishedCount,
      notifyChat: parsed.notifyChat,
      queuedChatCount,
      deduplicatedChatCount,
      skippedNoOptInCount,
    });

    return zHrShiftRosterPublishResult.parse({
      legalEntityId,
      weekStart: parsed.weekStart,
      weekEnd,
      publishedCount,
      alreadyPublishedCount,
      queuedChatCount,
      deduplicatedChatCount,
      skippedNoOptInCount,
    });
  },
});

export const hrShiftSmartCommands = [shiftRosterCopyWeek, shiftRosterPublish] as const;
