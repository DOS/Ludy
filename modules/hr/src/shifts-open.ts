// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 18 S18-2 (#7865): Open shifts & self-pickup bidding workflow with
// advisory-locked capacity enforcement, 12h short-rest / leave / holiday guards,
// L1 department scoping, and PDPL-safe link-only chat decision notifications.
import { sql } from 'kysely';
import {
  buildHrDeepLinkPath,
  isEffectiveHoliday,
  isHrChatGroupPayloadSafe,
  tableWrite,
  validateHrChatSummaryMeta,
  vietnamToday,
  zHrSelfShiftOpenClaimCancel,
  zHrSelfShiftOpenClaimSubmit,
  zHrSelfShiftOpenSlotList,
  zHrShiftOpenClaimDecide,
  zHrShiftOpenClaimList,
  zHrShiftOpenSlotClose,
  zHrShiftOpenSlotCreate,
  zHrShiftOpenSlotList,
  type HrOtCapWarning,
  type HrSelfShiftOpenClaimCancel,
  type HrSelfShiftOpenClaimResult,
  type HrSelfShiftOpenClaimSubmit,
  type HrSelfShiftOpenSlotList,
  type HrSelfShiftOpenSlotListResult,
  type HrSelfShiftOpenSlotView,
  type HrShiftOpenClaimDecide,
  type HrShiftOpenClaimDecisionResult,
  type HrShiftOpenClaimList,
  type HrShiftOpenClaimListResult,
  type HrShiftOpenClaimStatus,
  type HrShiftOpenClaimView,
  type HrShiftOpenIneligibleReason,
  type HrShiftOpenSlotClose,
  type HrShiftOpenSlotCreate,
  type HrShiftOpenSlotList,
  type HrShiftOpenSlotListResult,
  type HrShiftOpenSlotStatus,
  type HrShiftOpenSlotView,
  type OrgHolidayOverrideEntry,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { resolveWorkLocation, userOf } from './employees.ts';
import { loadHolidayOverrides, orgIncludeVietnamHolidays } from './holidays.ts';
import { STAFF_ROLES, resolveSelfEmployee } from './leave-requests.ts';
import { hrManifest } from './manifest.ts';
import {
  evaluateEmployeeArt107Caps,
  evaluateLaborCodeArt107Caps,
  loadActiveOvertimeTotalsByEmployees,
  loadOrgAnnualOvertimeCap,
  shiftTemplateNetHours,
} from './overtime-caps.ts';
import {
  SHORT_REST_MIN_MS,
  addDaysLocalDate,
  assertCanManageShiftScope,
  computeShiftWindowMs,
  forbiddenRosterError,
  isCrossBranchDisallowed,
  isoDateOnly,
  loadUnavailableSpans,
  loadVisibleEmployees,
  lockShiftEmployee,
  mondayOfLocalWeek,
  resolveManagerScope,
} from './shifts.ts';
import {
  isSoleOwnerOrg,
  loadDepartmentNameMap,
  loadManagedDepartmentSet,
  requireStage6bRole,
} from './stage6b-shared.ts';
import { loadManagedLocationSet, loadWorkLocationLabels } from './work-locations.ts';

type Trx = QueryContext['trx'];

interface ShiftTemplateRow {
  id: string;
  code: string;
  name: string;
  start_minute: number;
  end_minute: number;
  break_minutes: number;
  crosses_midnight: boolean;
  archived_at: Date | string | null;
}

interface OpenSlotRow {
  id: string;
  legal_entity_id: string;
  department_id: string | null;
  work_location_id: string | null;
  cross_branch_allowed: boolean;
  shift_template_id: string;
  work_date: Date | string;
  slots_needed: number;
  status: string;
  note: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface OpenClaimRow {
  id: string;
  legal_entity_id: string;
  open_slot_id: string;
  employee_id: string;
  status: string;
  note: string | null;
  reviewed_by: string | null;
  reviewed_at: Date | string | null;
  review_note: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface ShiftWindowAssignment {
  workDate: string;
  startMinute: number;
  endMinute: number;
  crossesMidnight: boolean;
}

function isoTs(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function isoTsNullable(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return isoTs(value);
}

function isPgCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;
}

function openSlotNotFound(): DomainError {
  return new DomainError('NOT_FOUND', 404, 'Không tìm thấy ca trống này');
}

function openClaimNotFound(): DomainError {
  return new DomainError('NOT_FOUND', 404, 'Không tìm thấy yêu cầu nhận ca trống này');
}

function templateNotFound(): DomainError {
  return new DomainError('NOT_FOUND', 404, 'Không tìm thấy mẫu ca làm việc');
}

async function loadDeptNameLookup(
  trx: Trx,
  orgId: string,
  departmentIds: readonly (string | null | undefined)[],
): Promise<Map<string, string>> {
  const unique = [...new Set(departmentIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
  if (unique.length === 0) return new Map();
  const map = await loadDepartmentNameMap(trx, orgId, unique);
  const out = new Map<string, string>();
  for (const [id, info] of map.entries()) {
    out.set(id, info.name);
  }
  return out;
}

async function loadTemplatesMap(
  trx: Trx,
  orgId: string,
  legalEntityId: string,
  templateIds: readonly string[],
): Promise<Map<string, ShiftTemplateRow>> {
  const unique = [...new Set(templateIds)];
  if (unique.length === 0) return new Map();
  const rows = await trx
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
    .where('id', 'in', unique)
    .execute();
  return new Map(rows.map((r) => [r.id, r]));
}

function hasShortRestConflict(
  existingAssignments: readonly ShiftWindowAssignment[],
  targetDate: string,
  targetTpl: Pick<ShiftTemplateRow, 'start_minute' | 'end_minute' | 'crosses_midnight'>,
): boolean {
  const { startMs: targetStartMs, endMs: targetEndMs } = computeShiftWindowMs(targetDate, {
    startMinute: targetTpl.start_minute,
    endMinute: targetTpl.end_minute,
    crossesMidnight: targetTpl.crosses_midnight,
  });
  for (const existing of existingAssignments) {
    if (existing.workDate === targetDate) return true;
    const { startMs, endMs } = computeShiftWindowMs(existing.workDate, existing);
    if (startMs < targetEndMs && endMs > targetStartMs) return true;
    const gapBefore = targetStartMs - endMs;
    if (gapBefore >= 0 && gapBefore < SHORT_REST_MIN_MS) return true;
    const gapAfter = startMs - targetEndMs;
    if (gapAfter >= 0 && gapAfter < SHORT_REST_MIN_MS) return true;
  }
  return false;
}

function toSlotStatus(raw: string): HrShiftOpenSlotStatus {
  if (raw === 'filled' || raw === 'closed' || raw === 'cancelled') return raw;
  return 'open';
}

function toClaimStatus(raw: string): HrShiftOpenClaimStatus {
  if (raw === 'approved' || raw === 'rejected' || raw === 'cancelled') return raw;
  return 'pending';
}

function buildOpenSlotView(
  slot: OpenSlotRow,
  tpl: ShiftTemplateRow | undefined,
  deptNames: Map<string, string>,
  locLabels: Map<string, { code: string; name: string }>,
  approvedCount: number,
  pendingCount: number,
): HrShiftOpenSlotView {
  const status = toSlotStatus(slot.status);
  const remainingSlots = status === 'open' ? Math.max(0, slot.slots_needed - approvedCount) : 0;
  const workLocationId = slot.work_location_id ?? null;
  const loc = workLocationId ? locLabels.get(workLocationId) : undefined;
  return {
    id: slot.id,
    legalEntityId: slot.legal_entity_id,
    departmentId: slot.department_id,
    departmentName: slot.department_id ? (deptNames.get(slot.department_id) ?? null) : null,
    workLocationId,
    workLocationCode: loc?.code ?? null,
    workLocationName: loc?.name ?? null,
    crossBranchAllowed: Boolean(slot.cross_branch_allowed),
    shiftTemplateId: slot.shift_template_id,
    shiftCode: tpl?.code ?? '',
    shiftName: tpl?.name ?? '',
    startMinute: tpl?.start_minute ?? 0,
    endMinute: tpl?.end_minute ?? 60,
    breakMinutes: tpl?.break_minutes ?? 0,
    crossesMidnight: tpl?.crosses_midnight ?? false,
    workDate: isoDateOnly(slot.work_date),
    slotsNeeded: slot.slots_needed,
    approvedCount,
    pendingCount,
    remainingSlots,
    status,
    note: slot.note,
    createdAt: isoTs(slot.created_at),
    updatedAt: isoTs(slot.updated_at),
  };
}

function buildSelfClaimResult(row: OpenClaimRow, otCapWarnings?: HrOtCapWarning[]): HrSelfShiftOpenClaimResult {
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    openSlotId: row.open_slot_id,
    employeeId: row.employee_id,
    status: toClaimStatus(row.status),
    note: row.note,
    reviewedBy: row.reviewed_by,
    reviewedAt: isoTsNullable(row.reviewed_at),
    reviewNote: row.review_note,
    ...(otCapWarnings !== undefined ? { otCapWarnings } : {}),
    createdAt: isoTs(row.created_at),
    updatedAt: isoTs(row.updated_at),
  };
}

async function acquireOpenSlotLock(trx: Trx, orgId: string, openSlotId: string): Promise<void> {
  await sql`
    SELECT pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(${`hr.shift.open_slot:${orgId.toLowerCase()}:${openSlotId.toLowerCase()}`}, 0)
    )
  `.execute(trx);
}

async function loadSlotClaimCounts(
  trx: Trx,
  orgId: string,
  legalEntityId: string,
  slotIds: readonly string[],
): Promise<Map<string, { approved: number; pending: number }>> {
  const counts = new Map<string, { approved: number; pending: number }>();
  if (slotIds.length === 0) return counts;
  const rows = await trx
    .selectFrom('ludy_hr.shift_open_claim')
    .select(['open_slot_id', 'status'])
    .where('org_id', '=', orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('open_slot_id', 'in', [...slotIds])
    .where('status', 'in', ['approved', 'pending'])
    .execute();
  for (const r of rows) {
    const cur = counts.get(r.open_slot_id) ?? { approved: 0, pending: 0 };
    if (r.status === 'approved') cur.approved += 1;
    else if (r.status === 'pending') cur.pending += 1;
    counts.set(r.open_slot_id, cur);
  }
  return counts;
}

async function loadApprovedOpenClaimCounts(
  trx: Trx,
  orgId: string,
  legalEntityId: string,
  slotIds: readonly string[],
): Promise<Map<string, number>> {
  const unique = [...new Set(slotIds)];
  const counts = new Map<string, number>();
  if (unique.length === 0) return counts;
  for (let i = 0; i < unique.length; i += 500) {
    const chunk = unique.slice(i, i + 500);
    const { rows } = await sql<{ open_slot_id: string; approved_count: number }>`
      SELECT open_slot_id, approved_count
        FROM ludy_hr.count_approved_open_slot_claims(
          ${orgId}::uuid,
          ${legalEntityId}::uuid,
          ${chunk}::uuid[]
        )
    `.execute(trx);
    for (const r of rows) {
      counts.set(r.open_slot_id, Number(r.approved_count));
    }
  }
  return counts;
}

async function computeEmployeeAssignmentWindows(
  trx: Trx,
  orgId: string,
  legalEntityId: string,
  employeeIds: readonly string[],
  minDate: string,
  maxDate: string,
  publishedOnly: boolean,
): Promise<Map<string, ShiftWindowAssignment[]>> {
  const byEmp = new Map<string, ShiftWindowAssignment[]>();
  const uniqueEmpIds = [...new Set(employeeIds)];
  if (uniqueEmpIds.length === 0) return byEmp;

  let q = trx
    .selectFrom('ludy_hr.shift_assignment')
    .select(['employee_id', 'shift_template_id', 'work_date'])
    .where('org_id', '=', orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('employee_id', 'in', uniqueEmpIds)
    .where('work_date', '>=', minDate)
    .where('work_date', '<=', maxDate);
  if (publishedOnly) {
    q = q.where('publish_status', '=', 'published');
  }
  const rows = await q.execute();
  if (rows.length === 0) return byEmp;

  const tplMap = await loadTemplatesMap(
    trx,
    orgId,
    legalEntityId,
    rows.map((r) => r.shift_template_id),
  );
  for (const r of rows) {
    const tpl = tplMap.get(r.shift_template_id);
    if (!tpl) continue;
    const list = byEmp.get(r.employee_id) ?? [];
    list.push({
      workDate: isoDateOnly(r.work_date),
      startMinute: tpl.start_minute,
      endMinute: tpl.end_minute,
      crossesMidnight: tpl.crosses_midnight,
    });
    byEmp.set(r.employee_id, list);
  }
  return byEmp;
}

async function enqueueOpenShiftDecisionChat(
  trx: Trx,
  orgId: string,
  args: {
    claimId: string;
    claimantUserId: string | null;
    workDate: string;
    decisionStatus: 'approved' | 'rejected';
  },
): Promise<{ queuedChatCount: number; deduplicatedChatCount: number }> {
  if (!args.claimantUserId) {
    return { queuedChatCount: 0, deduplicatedChatCount: 0 };
  }

  const [tenant, member, standingChannels] = await Promise.all([
    trx
      .selectFrom('ludy_kernel.tenant')
      .select(['slug'])
      .where('org_id', '=', orgId)
      .executeTakeFirst(),
    trx
      .selectFrom('ludy_kernel.tenant_member')
      .select(['user_id'])
      .where('org_id', '=', orgId)
      .where('user_id', '=', args.claimantUserId)
      .where('role', 'in', ['owner', 'admin', 'member'])
      .executeTakeFirst(),
    trx
      .selectFrom('ludy_hr.chat_channel as c')
      .innerJoin('ludy_kernel.tenant_member as tm', (j) =>
        j.onRef('tm.org_id', '=', 'c.org_id').onRef('tm.user_id', '=', 'c.saved_by'),
      )
      .select(['c.id', 'c.kind'])
      .where('c.org_id', '=', orgId)
      .where('c.enabled', '=', true)
      .where('c.kind', 'in', ['telegram', 'zalo_oa'])
      .where('tm.role', 'in', ['owner', 'admin'])
      .orderBy('c.created_at', 'asc')
      .orderBy('c.id', 'asc')
      .execute(),
  ]);

  if (!member || standingChannels.length === 0) {
    return { queuedChatCount: 0, deduplicatedChatCount: 0 };
  }

  const personalChannelIds = standingChannels.map((c) => c.id);
  const link = await trx
    .selectFrom('ludy_hr.member_chat_link')
    .select(['channel_id'])
    .where('org_id', '=', orgId)
    .where('user_id', '=', args.claimantUserId)
    .where('kind', 'in', ['telegram', 'zalo_oa'])
    .where('revoked_at', 'is', null)
    .where('consent_given_at', 'is not', null)
    .where('channel_id', 'in', personalChannelIds)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();

  if (!link) {
    return { queuedChatCount: 0, deduplicatedChatCount: 0 };
  }

  const deepLinkPath = buildHrDeepLinkPath(tenant?.slug, '/hr/my');
  if (!deepLinkPath) {
    throw new DomainError('HR_CHAT_DEEP_LINK_INVALID', 422, 'Đường dẫn thông báo HR không hợp lệ');
  }

  const metaResult = validateHrChatSummaryMeta({
    event: 'open_shift_decision',
    kind: 'open_shift_decision',
    status: args.decisionStatus,
    date: args.workDate,
  });
  if (!metaResult.ok) {
    throw new DomainError(metaResult.code, 422, metaResult.message);
  }

  const inserted = await trx
    .insertInto('ludy_hr.chat_delivery')
    .values({
      org_id: orgId,
      channel_id: link.channel_id,
      recipient_user_id: args.claimantUserId,
      kind: 'open_shift_decision',
      dedupe_key: `open_shift_decision:${args.claimId}:${args.decisionStatus}`,
      deep_link_path: deepLinkPath,
      summary_meta: JSON.stringify(metaResult.value),
      status: 'queued',
    })
    .onConflict((oc) => oc.constraint('chat_delivery_dedupe_uq').doNothing())
    .returning(['id'])
    .execute();

  const queuedChatCount = inserted.length;
  const deduplicatedChatCount = 1 - queuedChatCount;
  return { queuedChatCount, deduplicatedChatCount };
}

async function enqueueFloaterBroadcastChat(
  trx: Trx,
  orgId: string,
  args: {
    slotId: string;
    workDate: string;
    slotsNeeded: number;
  },
): Promise<number> {
  const [tenant, standingChannels] = await Promise.all([
    trx
      .selectFrom('ludy_kernel.tenant')
      .select(['slug'])
      .where('org_id', '=', orgId)
      .executeTakeFirst(),
    trx
      .selectFrom('ludy_hr.chat_channel as c')
      .innerJoin('ludy_kernel.tenant_member as tm', (j) =>
        j.onRef('tm.org_id', '=', 'c.org_id').onRef('tm.user_id', '=', 'c.saved_by'),
      )
      .select(['c.id', 'c.kind'])
      .where('c.org_id', '=', orgId)
      .where('c.enabled', '=', true)
      .where('c.kind', 'in', ['ludy_messenger', 'slack'])
      .where('tm.role', 'in', ['owner', 'admin'])
      .orderBy('c.created_at', 'asc')
      .orderBy('c.id', 'asc')
      .execute(),
  ]);

  if (standingChannels.length === 0) return 0;

  const deepLinkPath = buildHrDeepLinkPath(tenant?.slug, '/hr/my');
  if (!deepLinkPath) return 0;

  // PDPL content-free group broadcast: zero employee names, zero salaries, zero PII.
  const metaResult = validateHrChatSummaryMeta({
    event: 'open_shift_floater_broadcast',
    kind: 'open_shift_floater_broadcast',
    date: args.workDate,
    count: Math.min(args.slotsNeeded, 10_000),
    title: 'Ludy HR: Co ca trong moi mo nhan ho tro lien chi nhanh',
  });
  if (!metaResult.ok) return 0;
  if (
    !isHrChatGroupPayloadSafe({
      kind: 'open_shift_floater_broadcast',
      summaryMeta: metaResult.value,
      deepLinkPath,
    })
  ) {
    return 0;
  }

  const serializedMeta = JSON.stringify(metaResult.value);
  const deliveries = standingChannels.map((ch) => ({
    org_id: orgId,
    channel_id: ch.id,
    recipient_user_id: null as string | null,
    kind: 'open_shift_floater_broadcast',
    dedupe_key: `open_shift_floater:${args.slotId}:${ch.id}`,
    deep_link_path: deepLinkPath,
    summary_meta: serializedMeta,
    status: 'queued' as const,
  }));

  const inserted = await trx
    .insertInto('ludy_hr.chat_delivery')
    .values(deliveries)
    .onConflict((oc) => oc.constraint('chat_delivery_dedupe_uq').doNothing())
    .returning(['id'])
    .execute();
  return inserted.length;
}

function evaluateSelfSlotEligibility(args: {
  slotStatus: HrShiftOpenSlotStatus;
  remainingSlots: number;
  workDate: string;
  tpl: ShiftTemplateRow | undefined;
  claim: OpenClaimRow | undefined;
  empAssignments: readonly ShiftWindowAssignment[];
  empUnavailDates: ReadonlyArray<{ source: 'leave' | 'trip'; startOn: string; endOn: string }>;
  holidayOverrides: readonly OrgHolidayOverrideEntry[];
  includeVietnamDefaults?: boolean;
  isCrossBranch: boolean;
  crossBranchAllowed: boolean;
  empAllowCrossBranchShifts: boolean;
}): { eligible: boolean; ineligibleReason: HrShiftOpenIneligibleReason | null } {
  const {
    slotStatus,
    remainingSlots,
    workDate,
    tpl,
    claim,
    empAssignments,
    empUnavailDates,
    holidayOverrides,
    includeVietnamDefaults = true,
    isCrossBranch,
    crossBranchAllowed,
    empAllowCrossBranchShifts,
  } = args;

  if (claim && (claim.status === 'pending' || claim.status === 'approved')) {
    return { eligible: false, ineligibleReason: 'already_claimed' };
  }
  if (slotStatus !== 'open' || remainingSlots <= 0 || !tpl || tpl.archived_at !== null) {
    return { eligible: false, ineligibleReason: 'slot_unavailable' };
  }
  if (isCrossBranch && (!crossBranchAllowed || !empAllowCrossBranchShifts)) {
    return { eligible: false, ineligibleReason: 'cross_branch_disallowed' };
  }
  if (empAssignments.some((a) => a.workDate === workDate)) {
    return { eligible: false, ineligibleReason: 'already_assigned' };
  }
  const unavail = empUnavailDates.find((u) => workDate >= u.startOn && workDate <= u.endOn);
  if (unavail) {
    return {
      eligible: false,
      ineligibleReason: unavail.source === 'leave' ? 'approved_leave' : 'approved_trip',
    };
  }
  if (isEffectiveHoliday(workDate, holidayOverrides, includeVietnamDefaults)) {
    return { eligible: false, ineligibleReason: 'public_holiday' };
  }
  if (hasShortRestConflict(empAssignments, workDate, tpl)) {
    return { eligible: false, ineligibleReason: 'short_rest' };
  }
  return { eligible: true, ineligibleReason: null };
}

// ---------------------------------------------------------------------------
// Manager Open Slots & Claims
// ---------------------------------------------------------------------------

export const shiftOpenSlotList = defineQuery({
  name: 'hr.shift.open_slot.list',
  input: zHrShiftOpenSlotList,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input: HrShiftOpenSlotList): Promise<HrShiftOpenSlotListResult> => {
    const parsed = zHrShiftOpenSlotList.parse(input);
    const { isAdmin, legalEntityId, managedDeptIds, managedLocationIds } = await resolveManagerScope(
      ctx,
      parsed.legalEntityId,
      parsed.departmentId,
      { allowLocationManagers: true, requestedWorkLocationId: parsed.workLocationId },
    );
    const deptList = [...managedDeptIds];
    const locList = [...managedLocationIds];

    let q = ctx.trx
      .selectFrom('ludy_hr.shift_open_slot')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId);
    if (parsed.weekStart) {
      q = q
        .where('work_date', '>=', parsed.weekStart)
        .where('work_date', '<=', addDaysLocalDate(parsed.weekStart, 6));
    }
    if (parsed.status) {
      q = q.where('status', '=', parsed.status);
    }
    if (parsed.departmentId) {
      q = q.where('department_id', '=', parsed.departmentId);
    }
    if (parsed.workLocationId) {
      q = q.where('work_location_id', '=', parsed.workLocationId);
    }
    if (!isAdmin && !parsed.departmentId && !parsed.workLocationId) {
      if (deptList.length > 0 && locList.length > 0) {
        q = q.where((eb) =>
          eb.or([eb('department_id', 'in', deptList), eb('work_location_id', 'in', locList)]),
        );
      } else if (deptList.length > 0) {
        q = q.where('department_id', 'in', deptList);
      } else {
        q = q.where('work_location_id', 'in', locList);
      }
    }

    const slots = await q.orderBy('work_date', 'asc').orderBy('created_at', 'desc').limit(200).execute();
    if (slots.length === 0) {
      return { legalEntityId, slots: [] };
    }

    const [tplMap, deptNames, locLabels, countsBySlot] = await Promise.all([
      loadTemplatesMap(
        ctx.trx,
        ctx.orgId,
        legalEntityId,
        slots.map((s) => s.shift_template_id),
      ),
      loadDeptNameLookup(
        ctx.trx,
        ctx.orgId,
        slots.map((s) => s.department_id),
      ),
      loadWorkLocationLabels(
        ctx.trx,
        ctx.orgId,
        slots.map((s) => s.work_location_id),
      ),
      loadSlotClaimCounts(
        ctx.trx,
        ctx.orgId,
        legalEntityId,
        slots.map((s) => s.id),
      ),
    ]);

    return {
      legalEntityId,
      slots: slots.map((s) => {
        const c = countsBySlot.get(s.id) ?? { approved: 0, pending: 0 };
        return buildOpenSlotView(s, tplMap.get(s.shift_template_id), deptNames, locLabels, c.approved, c.pending);
      }),
    };
  },
});

export const shiftOpenSlotCreate = defineCommand({
  name: 'hr.shift.open_slot.create',
  input: zHrShiftOpenSlotCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: HrShiftOpenSlotCreate) => ({
    type: 'hr.shift_open_slot',
    id: input.workLocationId ?? input.departmentId ?? input.shiftTemplateId,
  }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'shift_open_slot', [
      'org_id',
      'legal_entity_id',
      'department_id',
      'work_location_id',
      'cross_branch_allowed',
      'shift_template_id',
      'work_date',
      'slots_needed',
      'status',
      'note',
      'created_by',
      'created_at',
      'updated_at',
    ]),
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
  handler: async (ctx, input: HrShiftOpenSlotCreate): Promise<HrShiftOpenSlotView> => {
    const parsed = zHrShiftOpenSlotCreate.parse(input);
    const { callerUserId, isAdmin, legalEntityId, managedDeptIds, managedLocationIds } = await resolveManagerScope(
      ctx,
      parsed.legalEntityId,
      parsed.departmentId ?? undefined,
      { allowLocationManagers: true, requestedWorkLocationId: parsed.workLocationId ?? undefined },
    );

    let effectiveWorkLocationId: string | null = null;
    if (parsed.workLocationId) {
      await resolveWorkLocation(ctx.trx, ctx.orgId, parsed.workLocationId, legalEntityId);
      effectiveWorkLocationId = parsed.workLocationId;
    } else if (
      !isAdmin &&
      parsed.workLocationId === undefined &&
      !parsed.departmentId &&
      managedDeptIds.size === 0 &&
      managedLocationIds.size === 1
    ) {
      const singleLocId = [...managedLocationIds][0]!;
      await resolveWorkLocation(ctx.trx, ctx.orgId, singleLocId, legalEntityId);
      effectiveWorkLocationId = singleLocId;
    }

    let effectiveDeptId: string | null = null;
    if (parsed.departmentId) {
      const dept = await ctx.trx
        .selectFrom('ludy_hr.department')
        .select(['id', 'legal_entity_id', 'archived_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', parsed.departmentId)
        .executeTakeFirst();
      if (!dept || dept.legal_entity_id !== legalEntityId || dept.archived_at !== null) {
        throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy phòng ban hợp lệ trong pháp nhân');
      }
      effectiveDeptId = dept.id;
    } else if (
      !isAdmin &&
      effectiveWorkLocationId === null &&
      parsed.departmentId === undefined &&
      managedDeptIds.size === 1
    ) {
      const singleDeptId = [...managedDeptIds][0]!;
      const dept = await ctx.trx
        .selectFrom('ludy_hr.department')
        .select(['id', 'legal_entity_id', 'archived_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', singleDeptId)
        .executeTakeFirst();
      if (!dept || dept.legal_entity_id !== legalEntityId || dept.archived_at !== null) {
        throw forbiddenRosterError();
      }
      effectiveDeptId = dept.id;
    }

    await assertCanManageShiftScope(ctx.trx, ctx.orgId, isAdmin, effectiveDeptId, effectiveWorkLocationId);

    const tpl = await ctx.trx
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
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('id', '=', parsed.shiftTemplateId)
      .executeTakeFirst();
    if (!tpl) throw templateNotFound();
    if (tpl.archived_at !== null) {
      throw new DomainError('HR_SHIFT_TEMPLATE_ARCHIVED', 409, 'Không thể mở ca trống bằng mẫu ca đã lưu trữ');
    }

    const inserted = await ctx.trx
      .insertInto('ludy_hr.shift_open_slot')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: legalEntityId,
        department_id: effectiveDeptId,
        work_location_id: effectiveWorkLocationId,
        cross_branch_allowed: parsed.crossBranchAllowed,
        shift_template_id: tpl.id,
        work_date: parsed.workDate,
        slots_needed: parsed.slotsNeeded,
        status: 'open',
        note: parsed.note && parsed.note.length > 0 ? parsed.note : null,
        created_by: callerUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    let queuedBroadcastChatCount = 0;
    if (parsed.crossBranchAllowed && parsed.broadcastToFloaters && isAdmin) {
      // Dedicated PDPL content-free chat broadcast for floaters (zero employee names/salaries).
      // Intentionally does NOT emit `hr.shift.published`, which targets already-assigned weekly
      // roster recipients and shares the weekly roster-publish notification dedupe key.
      // Non-admin branch managers cannot insert into ludy_hr.chat_delivery under RLS, so their
      // broadcastToFloaters intent is captured in the audit trail without failing the slot write.
      queuedBroadcastChatCount = await enqueueFloaterBroadcastChat(ctx.trx, ctx.orgId, {
        slotId: inserted.id,
        workDate: parsed.workDate,
        slotsNeeded: parsed.slotsNeeded,
      });
    }

    const [deptNames, locLabels] = await Promise.all([
      loadDeptNameLookup(ctx.trx, ctx.orgId, [effectiveDeptId]),
      loadWorkLocationLabels(ctx.trx, ctx.orgId, [effectiveWorkLocationId]),
    ]);

    ctx.audit({
      slotId: inserted.id,
      legalEntityId,
      departmentId: effectiveDeptId,
      workLocationId: effectiveWorkLocationId,
      crossBranchAllowed: parsed.crossBranchAllowed,
      broadcastToFloaters: parsed.broadcastToFloaters,
      queuedBroadcastChatCount,
      shiftTemplateId: tpl.id,
      workDate: parsed.workDate,
      slotsNeeded: parsed.slotsNeeded,
    });

    return buildOpenSlotView(inserted, tpl, deptNames, locLabels, 0, 0);
  },
});

export const shiftOpenSlotClose = defineCommand({
  name: 'hr.shift.open_slot.close',
  input: zHrShiftOpenSlotClose,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: HrShiftOpenSlotClose) => ({ type: 'hr.shift_open_slot', id: input.id }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'shift_open_slot', ['status', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'shift_open_claim', [
      'status',
      'reviewed_by',
      'reviewed_at',
      'review_note',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrShiftOpenSlotClose): Promise<HrShiftOpenSlotView> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
    const isAdmin = role === 'owner' || role === 'admin';
    const parsed = zHrShiftOpenSlotClose.parse(input);

    if (!isAdmin) {
      const [managedDepts, managedLocs] = await Promise.all([
        loadManagedDepartmentSet(ctx.trx, ctx.orgId, callerUserId),
        loadManagedLocationSet(ctx.trx, ctx.orgId, callerUserId),
      ]);
      if (managedDepts.length === 0 && managedLocs.length === 0) {
        throw forbiddenRosterError();
      }
    }

    await acquireOpenSlotLock(ctx.trx, ctx.orgId, parsed.id);

    const slot = await ctx.trx
      .selectFrom('ludy_hr.shift_open_slot')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.id)
      .forUpdate()
      .executeTakeFirst();
    if (!slot) throw openSlotNotFound();

    await assertCanManageShiftScope(ctx.trx, ctx.orgId, isAdmin, slot.department_id, slot.work_location_id);

    if (slot.status !== 'open') {
      throw new DomainError('HR_SHIFT_OPEN_SLOT_NOT_OPEN', 409, 'Ca trống này không còn ở trạng thái đang mở');
    }

    const updatedSlot = await ctx.trx
      .updateTable('ludy_hr.shift_open_slot')
      .set({ status: 'closed', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', slot.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    const autoRejected = await ctx.trx
      .updateTable('ludy_hr.shift_open_claim')
      .set({
        status: 'rejected',
        reviewed_by: callerUserId,
        reviewed_at: ctx.now,
        review_note: 'slot_closed',
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', slot.legal_entity_id)
      .where('open_slot_id', '=', slot.id)
      .where('status', '=', 'pending')
      .returning(['id'])
      .execute();

    const [tplMap, deptNames, locLabels, countsBySlot] = await Promise.all([
      loadTemplatesMap(ctx.trx, ctx.orgId, slot.legal_entity_id, [slot.shift_template_id]),
      loadDeptNameLookup(ctx.trx, ctx.orgId, [slot.department_id]),
      loadWorkLocationLabels(ctx.trx, ctx.orgId, [slot.work_location_id]),
      loadSlotClaimCounts(ctx.trx, ctx.orgId, slot.legal_entity_id, [slot.id]),
    ]);
    const counts = countsBySlot.get(slot.id) ?? { approved: 0, pending: 0 };

    ctx.audit({
      slotId: slot.id,
      legalEntityId: slot.legal_entity_id,
      workDate: isoDateOnly(slot.work_date),
      autoRejectedCount: autoRejected.length,
    });

    return buildOpenSlotView(
      updatedSlot,
      tplMap.get(slot.shift_template_id),
      deptNames,
      locLabels,
      counts.approved,
      counts.pending,
    );
  },
});

export const shiftOpenClaimList = defineQuery({
  name: 'hr.shift.open_claim.list',
  input: zHrShiftOpenClaimList,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input: HrShiftOpenClaimList): Promise<HrShiftOpenClaimListResult> => {
    const parsed = zHrShiftOpenClaimList.parse(input);
    const { isAdmin, legalEntityId, managedDeptIds, managedLocationIds } = await resolveManagerScope(
      ctx,
      parsed.legalEntityId,
      parsed.departmentId,
      { allowLocationManagers: true, requestedWorkLocationId: parsed.workLocationId },
    );
    const deptList = [...managedDeptIds];
    const locList = [...managedLocationIds];

    let q = ctx.trx
      .selectFrom('ludy_hr.shift_open_claim as c')
      .innerJoin('ludy_hr.shift_open_slot as s', (j) =>
        j
          .onRef('s.org_id', '=', 'c.org_id')
          .onRef('s.legal_entity_id', '=', 'c.legal_entity_id')
          .onRef('s.id', '=', 'c.open_slot_id'),
      )
      .select([
        'c.id as id',
        'c.legal_entity_id as legal_entity_id',
        'c.open_slot_id as open_slot_id',
        'c.employee_id as employee_id',
        'c.status as status',
        'c.note as note',
        'c.reviewed_by as reviewed_by',
        'c.reviewed_at as reviewed_at',
        'c.review_note as review_note',
        'c.created_at as created_at',
        'c.updated_at as updated_at',
        's.work_date as work_date',
        's.department_id as slot_department_id',
        's.work_location_id as slot_work_location_id',
        's.cross_branch_allowed as slot_cross_branch_allowed',
        's.shift_template_id as shift_template_id',
        's.status as slot_status',
        's.slots_needed as slots_needed',
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.legal_entity_id', '=', legalEntityId);

    if (parsed.openSlotId) {
      q = q.where('c.open_slot_id', '=', parsed.openSlotId);
    }
    if (parsed.status) {
      q = q.where('c.status', '=', parsed.status);
    }
    if (parsed.weekStart) {
      q = q
        .where('s.work_date', '>=', parsed.weekStart)
        .where('s.work_date', '<=', addDaysLocalDate(parsed.weekStart, 6));
    }
    if (parsed.departmentId) {
      q = q.where('s.department_id', '=', parsed.departmentId);
    }
    if (parsed.workLocationId) {
      q = q.where('s.work_location_id', '=', parsed.workLocationId);
    }
    if (!isAdmin && !parsed.departmentId && !parsed.workLocationId) {
      if (deptList.length > 0 && locList.length > 0) {
        q = q.where((eb) =>
          eb.or([eb('s.department_id', 'in', deptList), eb('s.work_location_id', 'in', locList)]),
        );
      } else if (deptList.length > 0) {
        q = q.where('s.department_id', 'in', deptList);
      } else {
        q = q.where('s.work_location_id', 'in', locList);
      }
    }

    const rows = await q.orderBy('c.created_at', 'desc').limit(200).execute();
    if (rows.length === 0) {
      return { legalEntityId, claims: [] };
    }

    const workDates = rows.map((r) => isoDateOnly(r.work_date)).sort();
    const minDate = workDates[0]!;
    const maxDate = workDates[workDates.length - 1]!;
    const extStart = addDaysLocalDate(minDate, -1);
    const extEnd = addDaysLocalDate(maxDate, 1);
    const claimEmpIds = [...new Set(rows.map((r) => r.employee_id))];

    const [visibleEmps, tplMap, assignWindowsByEmp, unavailRows, holidayOverrides, locLabels, includeVietnamDefaults] = await Promise.all([
      loadVisibleEmployees(ctx.trx, ctx.orgId, legalEntityId),
      loadTemplatesMap(
        ctx.trx,
        ctx.orgId,
        legalEntityId,
        rows.map((r) => r.shift_template_id),
      ),
      computeEmployeeAssignmentWindows(ctx.trx, ctx.orgId, legalEntityId, claimEmpIds, extStart, extEnd, false),
      loadUnavailableSpans(ctx.trx, ctx.orgId, legalEntityId, minDate, maxDate),
      loadHolidayOverrides(ctx.trx, ctx.orgId, legalEntityId, minDate, maxDate),
      loadWorkLocationLabels(
        ctx.trx,
        ctx.orgId,
        rows.map((r) => r.slot_work_location_id),
      ),
      orgIncludeVietnamHolidays(ctx.trx, ctx.orgId),
    ]);

    const empMap = new Map(visibleEmps.map((e) => [e.id, e]));
    const deptNames = await loadDeptNameLookup(ctx.trx, ctx.orgId, [
      ...rows.map((r) => r.slot_department_id),
      ...visibleEmps.map((e) => e.department_id),
    ]);

    const unavailByEmp = new Map<string, Array<{ startOn: string; endOn: string }>>();
    for (const u of unavailRows) {
      const list = unavailByEmp.get(u.employee_id) ?? [];
      list.push({ startOn: isoDateOnly(u.start_on), endOn: isoDateOnly(u.end_on) });
      unavailByEmp.set(u.employee_id, list);
    }

    const claims: HrShiftOpenClaimView[] = rows.map((r) => {
      const emp = empMap.get(r.employee_id);
      const tpl = tplMap.get(r.shift_template_id);
      const workDate = isoDateOnly(r.work_date);
      const empUnavail = unavailByEmp.get(r.employee_id) ?? [];
      const hasLeaveConflict =
        empUnavail.some((u) => workDate >= u.startOn && workDate <= u.endOn) ||
        isEffectiveHoliday(workDate, holidayOverrides, includeVietnamDefaults);
      const empWindows = assignWindowsByEmp.get(r.employee_id) ?? [];
      const hasRestConflict = tpl ? hasShortRestConflict(empWindows, workDate, tpl) : false;
      const loc = r.slot_work_location_id ? locLabels.get(r.slot_work_location_id) : undefined;

      return {
        id: r.id,
        legalEntityId: r.legal_entity_id,
        openSlotId: r.open_slot_id,
        workDate,
        departmentId: r.slot_department_id,
        departmentName: r.slot_department_id ? (deptNames.get(r.slot_department_id) ?? null) : null,
        workLocationId: r.slot_work_location_id,
        workLocationCode: loc?.code ?? null,
        workLocationName: loc?.name ?? null,
        crossBranchAllowed: Boolean(r.slot_cross_branch_allowed),
        shiftTemplateId: r.shift_template_id,
        shiftCode: tpl?.code ?? '',
        shiftName: tpl?.name ?? '',
        startMinute: tpl?.start_minute ?? 0,
        endMinute: tpl?.end_minute ?? 60,
        crossesMidnight: tpl?.crosses_midnight ?? false,
        slotStatus: toSlotStatus(r.slot_status),
        slotsNeeded: r.slots_needed,
        employeeId: r.employee_id,
        employeeName: emp?.display_name ?? 'Nhân viên',
        employeeDepartmentId: emp?.department_id ?? null,
        employeeDepartmentName: emp?.department_id ? (deptNames.get(emp.department_id) ?? null) : null,
        status: toClaimStatus(r.status),
        note: r.note,
        reviewedBy: r.reviewed_by,
        reviewedAt: isoTsNullable(r.reviewed_at),
        reviewNote: r.review_note,
        hasRestConflict,
        hasLeaveConflict,
        createdAt: isoTs(r.created_at),
        updatedAt: isoTs(r.updated_at),
      };
    });

    return { legalEntityId, claims };
  },
});

export const shiftOpenClaimApprove = defineCommand({
  name: 'hr.shift.open_claim.approve',
  input: zHrShiftOpenClaimDecide,
  risk: 'R2',
  sideEffect: 'external',
  access: STAFF_ROLES,
  target: (input: HrShiftOpenClaimDecide) => ({ type: 'hr.shift_open_claim', id: input.claimId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'shift_open_claim', [
      'status',
      'reviewed_by',
      'reviewed_at',
      'review_note',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'shift_open_slot', ['status', 'updated_at']),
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
  handler: async (ctx, input: HrShiftOpenClaimDecide): Promise<HrShiftOpenClaimDecisionResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
    const isAdmin = role === 'owner' || role === 'admin';
    const parsed = zHrShiftOpenClaimDecide.parse(input);

    if (parsed.notifyChat && !isAdmin) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ chủ sở hữu hoặc quản trị viên mới được gửi thông báo nhận ca qua Chat / Zalo OA',
      );
    }

    const claimPre = await ctx.trx
      .selectFrom('ludy_hr.shift_open_claim')
      .select(['id', 'open_slot_id', 'employee_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.claimId)
      .executeTakeFirst();
    if (!claimPre) throw openClaimNotFound();

    await acquireOpenSlotLock(ctx.trx, ctx.orgId, claimPre.open_slot_id);

    const emp = await lockShiftEmployee(ctx.trx, ctx.orgId, claimPre.employee_id);

    const slot = await ctx.trx
      .selectFrom('ludy_hr.shift_open_slot')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', claimPre.open_slot_id)
      .forUpdate()
      .executeTakeFirst();
    if (!slot) throw openSlotNotFound();

    const claim = await ctx.trx
      .selectFrom('ludy_hr.shift_open_claim')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.claimId)
      .forUpdate()
      .executeTakeFirst();
    if (!claim) throw openClaimNotFound();

    await assertCanManageShiftScope(ctx.trx, ctx.orgId, isAdmin, slot.department_id, slot.work_location_id);

    if (callerUserId === emp.user_id) {
      const soleOwner = await isSoleOwnerOrg(ctx.trx, ctx.orgId, callerUserId, role);
      if (!soleOwner) {
        throw new DomainError('FORBIDDEN', 403, 'Không thể tự duyệt đơn nhận ca trống của chính mình');
      }
    }

    if (claim.status !== 'pending') {
      throw new DomainError('HR_SHIFT_OPEN_CLAIM_NOT_PENDING', 409, 'Yêu cầu nhận ca này đã được xử lý trước đó');
    }
    if (slot.status !== 'open') {
      throw new DomainError('HR_SHIFT_OPEN_SLOT_NOT_OPEN', 409, 'Ca trống này đã đủ người hoặc đã đóng');
    }
    if (slot.department_id !== null && emp.department_id !== slot.department_id) {
      throw new DomainError(
        'HR_SHIFT_OPEN_CLAIM_INELIGIBLE',
        409,
        'Nhân viên không còn thuộc phòng ban của ca trống này',
      );
    }
    // Admin callers pre-validate both slot.cross_branch_allowed and employee.allow_cross_branch_shifts
    // against payroll_employee. Non-admin branch managers cannot SELECT payroll_employee under RLS;
    // their approval still enforces employee.allow_cross_branch_shifts unconditionally via the
    // SECURITY DEFINER shift_assignment_insert_guard trigger (translated to HR_SHIFT_CROSS_BRANCH_DISALLOWED below),
    // while slot.cross_branch_allowed is enforced at self-claim submission under is_self_employee RLS.
    if (isAdmin && slot.work_location_id !== null) {
      const empBranch = await ctx.trx
        .selectFrom('ludy_hr.payroll_employee')
        .select(['home_location_id', 'allow_cross_branch_shifts'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', emp.id)
        .executeTakeFirst();
      const isCrossBranch = Boolean(
        empBranch?.home_location_id && empBranch.home_location_id !== slot.work_location_id,
      );
      if (isCrossBranch && (!slot.cross_branch_allowed || !empBranch?.allow_cross_branch_shifts)) {
        throw new DomainError(
          'HR_SHIFT_CROSS_BRANCH_DISALLOWED',
          409,
          'Nhân viên không được phép nhận ca liên chi nhánh này',
        );
      }
    }

    const existingApproved = await ctx.trx
      .selectFrom('ludy_hr.shift_open_claim')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', slot.legal_entity_id)
      .where('open_slot_id', '=', slot.id)
      .where('status', '=', 'approved')
      .execute();
    if (existingApproved.length >= slot.slots_needed) {
      throw new DomainError('HR_SHIFT_OPEN_CLAIM_CAPACITY_FULL', 409, 'Ca trống này đã đủ số lượng nhân sự cần nhận');
    }

    const tpl = await ctx.trx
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
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', slot.legal_entity_id)
      .where('id', '=', slot.shift_template_id)
      .executeTakeFirst();
    if (!tpl) throw templateNotFound();
    if (tpl.archived_at !== null) {
      throw new DomainError('HR_SHIFT_TEMPLATE_ARCHIVED', 409, 'Không thể duyệt nhận ca vì mẫu ca đã bị lưu trữ');
    }

    const workDate = isoDateOnly(slot.work_date);
    const extStart = addDaysLocalDate(workDate, -1);
    const extEnd = addDaysLocalDate(workDate, 1);

    const [assignWindowsByEmp, unavailRows, holidayOverrides, includeVietnamDefaults] = await Promise.all([
      computeEmployeeAssignmentWindows(ctx.trx, ctx.orgId, slot.legal_entity_id, [emp.id], extStart, extEnd, false),
      loadUnavailableSpans(ctx.trx, ctx.orgId, slot.legal_entity_id, workDate, workDate),
      loadHolidayOverrides(ctx.trx, ctx.orgId, slot.legal_entity_id, workDate, workDate),
      orgIncludeVietnamHolidays(ctx.trx, ctx.orgId),
    ]);

    const empWindows = assignWindowsByEmp.get(emp.id) ?? [];
    const empUnavail = unavailRows.filter((u) => u.employee_id === emp.id);
    if (empWindows.some((w) => w.workDate === workDate)) {
      throw new DomainError(
        'HR_SHIFT_OPEN_CLAIM_INELIGIBLE',
        409,
        'Nhân viên đã có ca làm việc khác trong ngày này',
      );
    }
    if (empUnavail.some((u) => workDate >= isoDateOnly(u.start_on) && workDate <= isoDateOnly(u.end_on))) {
      throw new DomainError(
        'HR_SHIFT_OPEN_CLAIM_INELIGIBLE',
        409,
        'Nhân viên đang có đơn nghỉ phép hoặc công tác đã duyệt trong ngày này',
      );
    }
    if (isEffectiveHoliday(workDate, holidayOverrides, includeVietnamDefaults)) {
      throw new DomainError(
        'HR_SHIFT_OPEN_CLAIM_INELIGIBLE',
        409,
        'Ngày làm việc trùng ngày nghỉ lễ theo quy định hoặc lịch nghỉ của đơn vị',
      );
    }
    if (hasShortRestConflict(empWindows, workDate, tpl)) {
      throw new DomainError(
        'HR_SHIFT_OPEN_CLAIM_INELIGIBLE',
        409,
        'Không đủ thời gian nghỉ tối thiểu 12 giờ so với ca liền kề',
      );
    }

    let createdAssignment: { id: string };
    try {
      createdAssignment = await ctx.trx
        .insertInto('ludy_hr.shift_assignment')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: slot.legal_entity_id,
          employee_id: emp.id,
          department_id: slot.department_id ?? emp.department_id,
          work_location_id: slot.work_location_id ?? null,
          shift_template_id: slot.shift_template_id,
          work_date: workDate,
          note: claim.note ?? slot.note ?? null,
          publish_status: 'published',
          published_at: ctx.now,
          created_by: callerUserId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();
    } catch (error) {
      if (isPgCode(error, '23505')) {
        throw new DomainError(
          'HR_SHIFT_OPEN_CLAIM_INELIGIBLE',
          409,
          'Nhân viên đã có ca làm việc khác trong ngày này',
        );
      }
      if (isCrossBranchDisallowed(error)) {
        throw new DomainError(
          'HR_SHIFT_CROSS_BRANCH_DISALLOWED',
          409,
          'Nhân viên không được phép nhận ca liên chi nhánh này',
        );
      }
      throw error;
    }

    const reviewNote = parsed.reviewNote && parsed.reviewNote.length > 0 ? parsed.reviewNote : null;
    const updatedClaim = await ctx.trx
      .updateTable('ludy_hr.shift_open_claim')
      .set({
        status: 'approved',
        reviewed_by: callerUserId,
        reviewed_at: ctx.now,
        review_note: reviewNote,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', claim.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    const nextApprovedCount = existingApproved.length + 1;
    let updatedSlot = slot;
    let autoRejectedCount = 0;

    if (nextApprovedCount >= slot.slots_needed) {
      updatedSlot = await ctx.trx
        .updateTable('ludy_hr.shift_open_slot')
        .set({ status: 'filled', updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', slot.id)
        .returningAll()
        .executeTakeFirstOrThrow();

      const autoRejected = await ctx.trx
        .updateTable('ludy_hr.shift_open_claim')
        .set({
          status: 'rejected',
          reviewed_by: callerUserId,
          reviewed_at: ctx.now,
          review_note: 'slot_filled',
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', slot.legal_entity_id)
        .where('open_slot_id', '=', slot.id)
        .where('status', '=', 'pending')
        .where('id', '!=', claim.id)
        .returning(['id'])
        .execute();
      autoRejectedCount = autoRejected.length;
    }

    let queuedChatCount = 0;
    let deduplicatedChatCount = 0;
    if (parsed.notifyChat) {
      const chatRes = await enqueueOpenShiftDecisionChat(ctx.trx, ctx.orgId, {
        claimId: claim.id,
        claimantUserId: emp.user_id,
        workDate,
        decisionStatus: 'approved',
      });
      queuedChatCount = chatRes.queuedChatCount;
      deduplicatedChatCount = chatRes.deduplicatedChatCount;
    }

    const [countsBySlot, deptNames, locLabels, capEval] = await Promise.all([
      loadSlotClaimCounts(ctx.trx, ctx.orgId, slot.legal_entity_id, [slot.id]),
      loadDeptNameLookup(ctx.trx, ctx.orgId, [slot.department_id, emp.department_id]),
      loadWorkLocationLabels(ctx.trx, ctx.orgId, [slot.work_location_id]),
      evaluateEmployeeArt107Caps(ctx.trx, ctx.orgId, {
        employeeId: emp.id,
        workDate,
        overrideNormalShiftHours: shiftTemplateNetHours(tpl),
      }),
    ]);
    const counts = countsBySlot.get(slot.id) ?? { approved: nextApprovedCount, pending: 0 };
    const slotLoc = slot.work_location_id ? locLabels.get(slot.work_location_id) : undefined;

    ctx.audit({
      claimId: claim.id,
      openSlotId: slot.id,
      employeeId: emp.id,
      assignmentId: createdAssignment.id,
      workDate,
      workLocationId: slot.work_location_id ?? null,
      slotStatus: updatedSlot.status,
      autoRejectedCount,
      notifyChat: parsed.notifyChat,
      queuedChatCount,
    });

    const slotView = buildOpenSlotView(updatedSlot, tpl, deptNames, locLabels, counts.approved, counts.pending);
    const claimView: HrShiftOpenClaimView = {
      id: updatedClaim.id,
      legalEntityId: updatedClaim.legal_entity_id,
      openSlotId: updatedClaim.open_slot_id,
      workDate,
      departmentId: slot.department_id,
      departmentName: slot.department_id ? (deptNames.get(slot.department_id) ?? null) : null,
      workLocationId: slot.work_location_id ?? null,
      workLocationCode: slotLoc?.code ?? null,
      workLocationName: slotLoc?.name ?? null,
      crossBranchAllowed: Boolean(slot.cross_branch_allowed),
      shiftTemplateId: slot.shift_template_id,
      shiftCode: tpl.code,
      shiftName: tpl.name,
      startMinute: tpl.start_minute,
      endMinute: tpl.end_minute,
      crossesMidnight: tpl.crosses_midnight,
      slotStatus: slotView.status,
      slotsNeeded: slot.slots_needed,
      employeeId: emp.id,
      employeeName: emp.display_name,
      employeeDepartmentId: emp.department_id,
      employeeDepartmentName: emp.department_id ? (deptNames.get(emp.department_id) ?? null) : null,
      status: toClaimStatus(updatedClaim.status),
      note: updatedClaim.note,
      reviewedBy: updatedClaim.reviewed_by,
      reviewedAt: isoTsNullable(updatedClaim.reviewed_at),
      reviewNote: updatedClaim.review_note,
      hasRestConflict: false,
      hasLeaveConflict: false,
      createdAt: isoTs(updatedClaim.created_at),
      updatedAt: isoTs(updatedClaim.updated_at),
    };

    return {
      claim: claimView,
      slot: slotView,
      assignmentId: createdAssignment.id,
      autoRejectedCount,
      queuedChatCount,
      deduplicatedChatCount,
      otCapWarnings: capEval.warnings,
    };
  },
});

export const shiftOpenClaimReject = defineCommand({
  name: 'hr.shift.open_claim.reject',
  input: zHrShiftOpenClaimDecide,
  risk: 'R2',
  sideEffect: 'external',
  access: STAFF_ROLES,
  target: (input: HrShiftOpenClaimDecide) => ({ type: 'hr.shift_open_claim', id: input.claimId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'shift_open_claim', [
      'status',
      'reviewed_by',
      'reviewed_at',
      'review_note',
      'updated_at',
    ]),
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
  handler: async (ctx, input: HrShiftOpenClaimDecide): Promise<HrShiftOpenClaimDecisionResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
    const isAdmin = role === 'owner' || role === 'admin';
    const parsed = zHrShiftOpenClaimDecide.parse(input);

    if (parsed.notifyChat && !isAdmin) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ chủ sở hữu hoặc quản trị viên mới được gửi thông báo nhận ca qua Chat / Zalo OA',
      );
    }

    const claimPre = await ctx.trx
      .selectFrom('ludy_hr.shift_open_claim')
      .select(['id', 'open_slot_id', 'employee_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.claimId)
      .executeTakeFirst();
    if (!claimPre) throw openClaimNotFound();

    await acquireOpenSlotLock(ctx.trx, ctx.orgId, claimPre.open_slot_id);

    const emp = await lockShiftEmployee(ctx.trx, ctx.orgId, claimPre.employee_id, { allowEnded: true });

    const slot = await ctx.trx
      .selectFrom('ludy_hr.shift_open_slot')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', claimPre.open_slot_id)
      .forUpdate()
      .executeTakeFirst();
    if (!slot) throw openSlotNotFound();

    const claim = await ctx.trx
      .selectFrom('ludy_hr.shift_open_claim')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.claimId)
      .forUpdate()
      .executeTakeFirst();
    if (!claim) throw openClaimNotFound();

    await assertCanManageShiftScope(ctx.trx, ctx.orgId, isAdmin, slot.department_id, slot.work_location_id);

    if (callerUserId === emp.user_id) {
      const soleOwner = await isSoleOwnerOrg(ctx.trx, ctx.orgId, callerUserId, role);
      if (!soleOwner) {
        throw new DomainError('FORBIDDEN', 403, 'Không thể tự xử lý đơn nhận ca trống của chính mình');
      }
    }

    if (claim.status !== 'pending') {
      throw new DomainError('HR_SHIFT_OPEN_CLAIM_NOT_PENDING', 409, 'Yêu cầu nhận ca này đã được xử lý trước đó');
    }

    const reviewNote = parsed.reviewNote && parsed.reviewNote.length > 0 ? parsed.reviewNote : null;
    const updatedClaim = await ctx.trx
      .updateTable('ludy_hr.shift_open_claim')
      .set({
        status: 'rejected',
        reviewed_by: callerUserId,
        reviewed_at: ctx.now,
        review_note: reviewNote,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', claim.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    const workDate = isoDateOnly(slot.work_date);
    let queuedChatCount = 0;
    let deduplicatedChatCount = 0;
    if (parsed.notifyChat) {
      const chatRes = await enqueueOpenShiftDecisionChat(ctx.trx, ctx.orgId, {
        claimId: claim.id,
        claimantUserId: emp.user_id,
        workDate,
        decisionStatus: 'rejected',
      });
      queuedChatCount = chatRes.queuedChatCount;
      deduplicatedChatCount = chatRes.deduplicatedChatCount;
    }

    const [tplMap, deptNames, locLabels, countsBySlot] = await Promise.all([
      loadTemplatesMap(ctx.trx, ctx.orgId, slot.legal_entity_id, [slot.shift_template_id]),
      loadDeptNameLookup(ctx.trx, ctx.orgId, [slot.department_id, emp.department_id]),
      loadWorkLocationLabels(ctx.trx, ctx.orgId, [slot.work_location_id]),
      loadSlotClaimCounts(ctx.trx, ctx.orgId, slot.legal_entity_id, [slot.id]),
    ]);
    const tpl = tplMap.get(slot.shift_template_id);
    const counts = countsBySlot.get(slot.id) ?? { approved: 0, pending: 0 };
    const slotLoc = slot.work_location_id ? locLabels.get(slot.work_location_id) : undefined;

    ctx.audit({
      claimId: claim.id,
      openSlotId: slot.id,
      employeeId: emp.id,
      workDate,
      notifyChat: parsed.notifyChat,
      queuedChatCount,
    });

    const slotView = buildOpenSlotView(slot, tpl, deptNames, locLabels, counts.approved, counts.pending);
    const claimView: HrShiftOpenClaimView = {
      id: updatedClaim.id,
      legalEntityId: updatedClaim.legal_entity_id,
      openSlotId: updatedClaim.open_slot_id,
      workDate,
      departmentId: slot.department_id,
      departmentName: slot.department_id ? (deptNames.get(slot.department_id) ?? null) : null,
      workLocationId: slot.work_location_id ?? null,
      workLocationCode: slotLoc?.code ?? null,
      workLocationName: slotLoc?.name ?? null,
      crossBranchAllowed: Boolean(slot.cross_branch_allowed),
      shiftTemplateId: slot.shift_template_id,
      shiftCode: tpl?.code ?? '',
      shiftName: tpl?.name ?? '',
      startMinute: tpl?.start_minute ?? 0,
      endMinute: tpl?.end_minute ?? 60,
      crossesMidnight: tpl?.crosses_midnight ?? false,
      slotStatus: slotView.status,
      slotsNeeded: slot.slots_needed,
      employeeId: emp.id,
      employeeName: emp.display_name,
      employeeDepartmentId: emp.department_id,
      employeeDepartmentName: emp.department_id ? (deptNames.get(emp.department_id) ?? null) : null,
      status: toClaimStatus(updatedClaim.status),
      note: updatedClaim.note,
      reviewedBy: updatedClaim.reviewed_by,
      reviewedAt: isoTsNullable(updatedClaim.reviewed_at),
      reviewNote: updatedClaim.review_note,
      hasRestConflict: false,
      hasLeaveConflict: false,
      createdAt: isoTs(updatedClaim.created_at),
      updatedAt: isoTs(updatedClaim.updated_at),
    };

    return {
      claim: claimView,
      slot: slotView,
      assignmentId: null,
      autoRejectedCount: 0,
      queuedChatCount,
      deduplicatedChatCount,
    };
  },
});

// ---------------------------------------------------------------------------
// Employee Self-Service Open Slots & Claims
// ---------------------------------------------------------------------------

export const selfShiftOpenSlotList = defineQuery({
  name: 'hr.self.shift.open_slot.list',
  input: zHrSelfShiftOpenSlotList,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input: HrSelfShiftOpenSlotList): Promise<HrSelfShiftOpenSlotListResult> => {
    const uid = userOf(ctx.actor);
    const parsed = zHrSelfShiftOpenSlotList.parse(input);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, uid);
    if (!emp) {
      throw new DomainError('HR_SELF_NOT_LINKED', 403, 'Tài khoản của bạn chưa được liên kết với hồ sơ nhân viên nào');
    }
    if (emp.status !== 'active') {
      throw new DomainError('HR_EMPLOYEE_ENDED', 409, 'Hồ sơ nhân viên đã kết thúc làm việc');
    }

    const today = vietnamToday(new Date());
    const weekStart = parsed.weekStart ?? mondayOfLocalWeek(today);
    const weekEnd = addDaysLocalDate(weekStart, 6);
    const extStart = addDaysLocalDate(weekStart, -1);
    const extEnd = addDaysLocalDate(weekEnd, 1);

    let slotQ = ctx.trx
      .selectFrom('ludy_hr.shift_open_slot')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', emp.legal_entity_id)
      .where('work_date', '>=', weekStart)
      .where('work_date', '<=', weekEnd);
    slotQ = emp.department_id
      ? slotQ.where((eb) => eb.or([eb('department_id', 'is', null), eb('department_id', '=', emp.department_id)]))
      : slotQ.where('department_id', 'is', null);
    if (parsed.workLocationId) {
      slotQ = slotQ.where('work_location_id', '=', parsed.workLocationId);
    }

    const [selfBranchProfile, rawSlots, myClaims, assignWindowsByEmp, leaveRows, tripRows, holidayOverrides, includeVietnamDefaults] =
      await Promise.all([
        ctx.trx
          .selectFrom('ludy_hr.payroll_employee')
          .select(['home_location_id', 'allow_cross_branch_shifts'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', emp.id)
          .executeTakeFirst(),
        slotQ.orderBy('work_date', 'asc').orderBy('created_at', 'desc').limit(200).execute(),
        ctx.trx
          .selectFrom('ludy_hr.shift_open_claim as c')
          .innerJoin('ludy_hr.shift_open_slot as s', (join) =>
            join
              .onRef('s.org_id', '=', 'c.org_id')
              .onRef('s.legal_entity_id', '=', 'c.legal_entity_id')
              .onRef('s.id', '=', 'c.open_slot_id'),
          )
          .selectAll('c')
          .where('c.org_id', '=', ctx.orgId)
          .where('c.legal_entity_id', '=', emp.legal_entity_id)
          .where('c.employee_id', '=', emp.id)
          .where('s.work_date', '>=', weekStart)
          .where('s.work_date', '<=', weekEnd)
          .orderBy('c.created_at', 'desc')
          .execute(),
        computeEmployeeAssignmentWindows(ctx.trx, ctx.orgId, emp.legal_entity_id, [emp.id], extStart, extEnd, true),
        ctx.trx
          .selectFrom('ludy_hr.leave_request')
          .select(['start_on', 'end_on'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', emp.legal_entity_id)
          .where('employee_id', '=', emp.id)
          .where('status', '=', 'approved')
          .where('start_on', '<=', weekEnd)
          .where('end_on', '>=', weekStart)
          .execute(),
        ctx.trx
          .selectFrom('ludy_hr.business_trip_request')
          .select(['start_on', 'end_on'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', emp.legal_entity_id)
          .where('employee_id', '=', emp.id)
          .where('status', '=', 'approved')
          .where('start_on', '<=', weekEnd)
          .where('end_on', '>=', weekStart)
          .execute(),
        loadHolidayOverrides(ctx.trx, ctx.orgId, emp.legal_entity_id, weekStart, weekEnd),
        orgIncludeVietnamHolidays(ctx.trx, ctx.orgId),
      ]);

    const claimBySlot = new Map<string, OpenClaimRow>();
    for (const c of myClaims) {
      const existing = claimBySlot.get(c.open_slot_id);
      if (!existing || (existing.status !== 'pending' && existing.status !== 'approved')) {
        claimBySlot.set(c.open_slot_id, c);
      }
    }

    const visibleSlots = rawSlots.filter((s) => s.status === 'open' || claimBySlot.has(s.id));
    if (visibleSlots.length === 0) {
      return {
        employeeId: emp.id,
        legalEntityId: emp.legal_entity_id,
        departmentId: emp.department_id,
        weekStart,
        weekEnd,
        slots: [],
      };
    }

    const slotYears = [...new Set(visibleSlots.map((s) => isoDateOnly(s.work_date).slice(0, 4)))];
    const [tplMap, deptNames, locLabels, approvedCountBySlot, annualCapHours, otAcc] = await Promise.all([
      loadTemplatesMap(
        ctx.trx,
        ctx.orgId,
        emp.legal_entity_id,
        visibleSlots.map((s) => s.shift_template_id),
      ),
      loadDeptNameLookup(
        ctx.trx,
        ctx.orgId,
        visibleSlots.map((s) => s.department_id),
      ),
      loadWorkLocationLabels(
        ctx.trx,
        ctx.orgId,
        visibleSlots.map((s) => s.work_location_id),
      ),
      loadApprovedOpenClaimCounts(
        ctx.trx,
        ctx.orgId,
        emp.legal_entity_id,
        visibleSlots.map((s) => s.id),
      ),
      loadOrgAnnualOvertimeCap(ctx.trx, ctx.orgId),
      loadActiveOvertimeTotalsByEmployees(ctx.trx, ctx.orgId, [emp.id], slotYears),
    ]);

    const empAssignments = assignWindowsByEmp.get(emp.id) ?? [];
    const empUnavailDates: Array<{ source: 'leave' | 'trip'; startOn: string; endOn: string }> = [
      ...leaveRows.map((l) => ({
        source: 'leave' as const,
        startOn: isoDateOnly(l.start_on),
        endOn: isoDateOnly(l.end_on),
      })),
      ...tripRows.map((t) => ({
        source: 'trip' as const,
        startOn: isoDateOnly(t.start_on),
        endOn: isoDateOnly(t.end_on),
      })),
    ];

    const empHomeLocId = selfBranchProfile?.home_location_id ?? null;
    const empAllowCrossBranch = Boolean(selfBranchProfile?.allow_cross_branch_shifts);

    const slots: HrSelfShiftOpenSlotView[] = visibleSlots.map((s) => {
      const tpl = tplMap.get(s.shift_template_id);
      const claim = claimBySlot.get(s.id);
      const slotStatus = toSlotStatus(s.status);
      const approvedCount = approvedCountBySlot.get(s.id) ?? 0;
      const remainingSlots = slotStatus === 'open' ? Math.max(0, s.slots_needed - approvedCount) : 0;
      const workDate = isoDateOnly(s.work_date);
      const workLocationId = s.work_location_id ?? null;
      const loc = workLocationId ? locLabels.get(workLocationId) : undefined;
      const crossBranchAllowed = Boolean(s.cross_branch_allowed);
      const isCrossBranch = Boolean(workLocationId && empHomeLocId && workLocationId !== empHomeLocId);
      const { eligible, ineligibleReason } = evaluateSelfSlotEligibility({
        slotStatus,
        remainingSlots,
        workDate,
        tpl,
        claim,
        empAssignments,
        empUnavailDates,
        holidayOverrides,
        includeVietnamDefaults,
        isCrossBranch,
        crossBranchAllowed,
        empAllowCrossBranchShifts: empAllowCrossBranch,
      });

      const capEval = tpl
        ? evaluateLaborCodeArt107Caps({
            normalShiftHoursToday: shiftTemplateNetHours(tpl),
            existingDailyOtHours: otAcc.dayHours.get(`${emp.id}:${workDate}`) ?? money(0),
            existingMonthlyOtHours: otAcc.monthHours.get(`${emp.id}:${workDate.slice(0, 7)}`) ?? money(0),
            existingAnnualOtHours: otAcc.yearHours.get(`${emp.id}:${workDate.slice(0, 4)}`) ?? money(0),
            annualCapHours,
          })
        : null;

      return {
        id: s.id,
        legalEntityId: s.legal_entity_id,
        departmentId: s.department_id,
        departmentName: s.department_id ? (deptNames.get(s.department_id) ?? null) : null,
        workLocationId,
        workLocationCode: loc?.code ?? null,
        workLocationName: loc?.name ?? null,
        crossBranchAllowed,
        isCrossBranch,
        shiftTemplateId: s.shift_template_id,
        shiftCode: tpl?.code ?? '',
        shiftName: tpl?.name ?? '',
        startMinute: tpl?.start_minute ?? 0,
        endMinute: tpl?.end_minute ?? 60,
        breakMinutes: tpl?.break_minutes ?? 0,
        crossesMidnight: tpl?.crosses_midnight ?? false,
        workDate,
        slotsNeeded: s.slots_needed,
        remainingSlots,
        status: slotStatus,
        note: s.note,
        claimId: claim?.id ?? null,
        claimStatus: claim ? toClaimStatus(claim.status) : null,
        claimNote: claim?.note ?? null,
        eligible,
        ineligibleReason,
        otCapWarnings: capEval ? capEval.warnings : [],
      };
    });

    return {
      employeeId: emp.id,
      legalEntityId: emp.legal_entity_id,
      departmentId: emp.department_id,
      weekStart,
      weekEnd,
      slots,
    };
  },
});

export const selfShiftOpenClaimSubmit = defineCommand({
  name: 'hr.self.shift.open_claim.submit',
  input: zHrSelfShiftOpenClaimSubmit,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: HrSelfShiftOpenClaimSubmit) => ({ type: 'hr.shift_open_claim', id: input.openSlotId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'shift_open_claim', [
      'org_id',
      'legal_entity_id',
      'open_slot_id',
      'employee_id',
      'status',
      'note',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrSelfShiftOpenClaimSubmit): Promise<HrSelfShiftOpenClaimResult> => {
    const uid = userOf(ctx.actor);
    const parsed = zHrSelfShiftOpenClaimSubmit.parse(input);
    const selfEmp = await resolveSelfEmployee(ctx.trx, ctx.orgId, uid);
    if (!selfEmp) {
      throw new DomainError('HR_SELF_NOT_LINKED', 403, 'Tài khoản của bạn chưa được liên kết với hồ sơ nhân viên nào');
    }

    await acquireOpenSlotLock(ctx.trx, ctx.orgId, parsed.openSlotId);

    const emp = await lockShiftEmployee(ctx.trx, ctx.orgId, selfEmp.id);

    const slot = await ctx.trx
      .selectFrom('ludy_hr.shift_open_slot')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', emp.legal_entity_id)
      .where('id', '=', parsed.openSlotId)
      .executeTakeFirst();
    if (!slot) throw openSlotNotFound();

    if (slot.department_id !== null && slot.department_id !== emp.department_id) {
      throw new DomainError('FORBIDDEN', 403, 'Ca trống này chỉ mở cho nhân viên thuộc phòng ban được chỉ định');
    }
    if (slot.status !== 'open') {
      throw new DomainError('HR_SHIFT_OPEN_SLOT_NOT_OPEN', 409, 'Ca trống này đã đủ người hoặc đã đóng');
    }

    const tpl = await ctx.trx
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
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', emp.legal_entity_id)
      .where('id', '=', slot.shift_template_id)
      .executeTakeFirst();
    if (!tpl) throw templateNotFound();
    if (tpl.archived_at !== null) {
      throw new DomainError('HR_SHIFT_TEMPLATE_ARCHIVED', 409, 'Mẫu ca của ca trống này đã bị lưu trữ');
    }

    const existingActiveClaim = await ctx.trx
      .selectFrom('ludy_hr.shift_open_claim')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', emp.legal_entity_id)
      .where('open_slot_id', '=', slot.id)
      .where('employee_id', '=', emp.id)
      .where('status', 'in', ['pending', 'approved'])
      .executeTakeFirst();
    if (existingActiveClaim) {
      throw new DomainError('HR_SHIFT_OPEN_CLAIM_DUPLICATE', 409, 'Bạn đã đăng ký nhận ca trống này rồi');
    }

    const workDate = isoDateOnly(slot.work_date);
    const extStart = addDaysLocalDate(workDate, -1);
    const extEnd = addDaysLocalDate(workDate, 1);

    const [selfBranchProfile, assignWindowsByEmp, leaveRows, tripRows, holidayOverrides, approvedCountBySlot, includeVietnamDefaults] =
      await Promise.all([
        ctx.trx
          .selectFrom('ludy_hr.payroll_employee')
          .select(['home_location_id', 'allow_cross_branch_shifts'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', emp.id)
          .executeTakeFirst(),
        computeEmployeeAssignmentWindows(ctx.trx, ctx.orgId, emp.legal_entity_id, [emp.id], extStart, extEnd, true),
        ctx.trx
          .selectFrom('ludy_hr.leave_request')
          .select(['start_on', 'end_on'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', emp.legal_entity_id)
          .where('employee_id', '=', emp.id)
          .where('status', '=', 'approved')
          .where('start_on', '<=', workDate)
          .where('end_on', '>=', workDate)
          .execute(),
        ctx.trx
          .selectFrom('ludy_hr.business_trip_request')
          .select(['start_on', 'end_on'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', emp.legal_entity_id)
          .where('employee_id', '=', emp.id)
          .where('status', '=', 'approved')
          .where('start_on', '<=', workDate)
          .where('end_on', '>=', workDate)
          .execute(),
        loadHolidayOverrides(ctx.trx, ctx.orgId, emp.legal_entity_id, workDate, workDate),
        loadApprovedOpenClaimCounts(ctx.trx, ctx.orgId, emp.legal_entity_id, [slot.id]),
        orgIncludeVietnamHolidays(ctx.trx, ctx.orgId),
      ]);

    const approvedCount = approvedCountBySlot.get(slot.id) ?? 0;
    const remainingSlots = Math.max(0, slot.slots_needed - approvedCount);
    if (remainingSlots <= 0) {
      throw new DomainError('HR_SHIFT_OPEN_SLOT_NOT_OPEN', 409, 'Ca trống này đã đủ người hoặc đã đóng');
    }

    const empAssignments = assignWindowsByEmp.get(emp.id) ?? [];
    const empUnavailDates: Array<{ source: 'leave' | 'trip'; startOn: string; endOn: string }> = [
      ...leaveRows.map((l) => ({
        source: 'leave' as const,
        startOn: isoDateOnly(l.start_on),
        endOn: isoDateOnly(l.end_on),
      })),
      ...tripRows.map((t) => ({
        source: 'trip' as const,
        startOn: isoDateOnly(t.start_on),
        endOn: isoDateOnly(t.end_on),
      })),
    ];

    const empHomeLocId = selfBranchProfile?.home_location_id ?? null;
    const empAllowCrossBranch = Boolean(selfBranchProfile?.allow_cross_branch_shifts);
    const isCrossBranch = Boolean(slot.work_location_id && empHomeLocId && slot.work_location_id !== empHomeLocId);

    const eligibility = evaluateSelfSlotEligibility({
      slotStatus: toSlotStatus(slot.status),
      remainingSlots,
      workDate,
      tpl,
      claim: undefined,
      empAssignments,
      empUnavailDates,
      holidayOverrides,
      includeVietnamDefaults,
      isCrossBranch,
      crossBranchAllowed: Boolean(slot.cross_branch_allowed),
      empAllowCrossBranchShifts: empAllowCrossBranch,
    });
    if (!eligibility.eligible) {
      const msg =
        eligibility.ineligibleReason === 'cross_branch_disallowed'
          ? 'Ca trống này không cho phép nhận liên chi nhánh hoặc hồ sơ của bạn chưa bật hỗ trợ liên chi nhánh'
          : 'Bạn không đủ điều kiện nhận ca trống này (trùng ca, nghỉ phép, ngày lễ hoặc nghỉ < 12 giờ)';
      throw new DomainError('HR_SHIFT_OPEN_CLAIM_INELIGIBLE', 409, msg);
    }

    let inserted: OpenClaimRow;
    try {
      inserted = await ctx.trx
        .insertInto('ludy_hr.shift_open_claim')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: emp.legal_entity_id,
          open_slot_id: slot.id,
          employee_id: emp.id,
          status: 'pending',
          note: parsed.note && parsed.note.length > 0 ? parsed.note : null,
          created_by: uid,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (error) {
      if (isPgCode(error, '23505')) {
        throw new DomainError('HR_SHIFT_OPEN_CLAIM_DUPLICATE', 409, 'Bạn đã đăng ký nhận ca trống này rồi');
      }
      throw error;
    }

    const capEval = await evaluateEmployeeArt107Caps(ctx.trx, ctx.orgId, {
      employeeId: emp.id,
      workDate,
      overrideNormalShiftHours: shiftTemplateNetHours(tpl),
    });

    ctx.audit({
      claimId: inserted.id,
      openSlotId: slot.id,
      employeeId: emp.id,
      workDate,
      isCrossBranch,
    });

    return buildSelfClaimResult(inserted, capEval.warnings);
  },
});

export const selfShiftOpenClaimCancel = defineCommand({
  name: 'hr.self.shift.open_claim.cancel',
  input: zHrSelfShiftOpenClaimCancel,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: HrSelfShiftOpenClaimCancel) => ({ type: 'hr.shift_open_claim', id: input.claimId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'shift_open_claim', ['status', 'updated_at'])],
  handler: async (ctx, input: HrSelfShiftOpenClaimCancel): Promise<HrSelfShiftOpenClaimResult> => {
    const uid = userOf(ctx.actor);
    const parsed = zHrSelfShiftOpenClaimCancel.parse(input);
    const selfEmp = await resolveSelfEmployee(ctx.trx, ctx.orgId, uid);
    if (!selfEmp) {
      throw new DomainError('HR_SELF_NOT_LINKED', 403, 'Tài khoản của bạn chưa được liên kết với hồ sơ nhân viên nào');
    }

    await lockShiftEmployee(ctx.trx, ctx.orgId, selfEmp.id, { allowEnded: true });

    const claim = await ctx.trx
      .selectFrom('ludy_hr.shift_open_claim')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.claimId)
      .forUpdate()
      .executeTakeFirst();
    if (!claim) throw openClaimNotFound();
    if (claim.employee_id !== selfEmp.id) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người đăng ký mới được hủy yêu cầu nhận ca trống');
    }
    if (claim.status !== 'pending') {
      throw new DomainError('HR_SHIFT_OPEN_CLAIM_NOT_PENDING', 409, 'Chỉ hủy được yêu cầu nhận ca đang chờ duyệt');
    }

    const updated = await ctx.trx
      .updateTable('ludy_hr.shift_open_claim')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', claim.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({
      claimId: updated.id,
      openSlotId: updated.open_slot_id,
      employeeId: selfEmp.id,
    });

    return buildSelfClaimResult(updated);
  },
});

export const hrShiftOpenCommands = [
  shiftOpenSlotCreate,
  shiftOpenSlotClose,
  shiftOpenClaimApprove,
  shiftOpenClaimReject,
  selfShiftOpenClaimSubmit,
  selfShiftOpenClaimCancel,
] as const;

export const hrShiftOpenQueries = [
  shiftOpenSlotList,
  shiftOpenClaimList,
  selfShiftOpenSlotList,
] as const;
