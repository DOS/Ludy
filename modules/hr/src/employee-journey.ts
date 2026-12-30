// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36-3 (#13685): Visual Onboarding Day 1-90 & Exit Checklist Journey commands and queries.
// One write path via Runtime.execute(); HR/owner/admin manage items; employees read own non-sensitive items only.
// Zero employee PII enters WORM audit_event or AI audit payloads.
import { sql } from 'kysely';
import {
  HR_JOURNEY_AI_STATES,
  HR_JOURNEY_CATALOG_BY_KEY,
  HR_JOURNEY_CLOSED_CATALOG,
  HR_JOURNEY_MILESTONE_BY_KIND,
  tableWrite,
  zHrJourneyAddItemInput,
  zHrJourneyAiAuditInput,
  zHrJourneyAiAuditRecordInput,
  zHrJourneyCreateFromTemplateInput,
  zHrJourneyItemRef,
  zHrJourneyListInput,
  zHrJourneySelfListInput,
  type HrJourneyAiState,
  type HrJourneyCategory,
  type HrJourneyCreateFromTemplateResult,
  type HrJourneyItemActionResult,
  type HrJourneyItemView,
  type HrJourneyKind,
  type HrJourneyListResult,
  type HrJourneyMilestone,
  type HrJourneyMilestoneSummary,
  type HrJourneyOwnerRole,
  type HrJourneyStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import {
  MANAGERS,
  assertLegalEntityAllowed,
  legalEntityScopeSql,
  lockEmployeeErasure,
  userOf,
  vietnamDay,
} from './employees.ts';
import { resolveSelfEmployee, selfNotLinked, STAFF_ROLES } from './leave-requests.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso } from './payroll-dates.ts';

const JOURNEY_INSERT_COLS = [
  'legal_entity_id',
  'employee_id',
  'journey_kind',
  'milestone',
  'category',
  'template_key',
  'title',
  'description',
  'owner_role',
  'assigned_user_id',
  'anchor_date',
  'due_on',
  'status',
  'is_sensitive',
  'sort_order',
  'created_by',
  'created_at',
  'updated_at',
] as const;

const employeeNotFound = () =>
  new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên trong phạm vi hiện tại');
const employeeErased = () =>
  new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã được xóa theo yêu cầu');
const journeyItemNotFound = () =>
  new DomainError('HR_JOURNEY_ITEM_NOT_FOUND', 404, 'Không tìm thấy mục checklist hành trình này');
const assigneeNotInOrg = () =>
  new DomainError('HR_JOURNEY_ASSIGNEE_NOT_IN_ORG', 400, 'Người phụ trách không thuộc tổ chức hiện tại');
const invalidTemplateKey = () =>
  new DomainError('HR_JOURNEY_INVALID_TEMPLATE_KEY', 400, 'Mã mẫu checklist không hợp lệ hoặc không khớp hành trình');
const templateAlreadyExists = () =>
  new DomainError('HR_JOURNEY_TEMPLATE_EXISTS', 409, 'Mục checklist mẫu này đã tồn tại cho nhân viên');
const journeyLimitReached = () =>
  new DomainError('HR_JOURNEY_LIMIT_REACHED', 409, 'Đã đạt giới hạn 200 mục checklist cho hành trình này');

const JOURNEY_READ_LIMIT = 200;

export interface HrJourneyAiAuditSource {
  employeeId: string;
  journeyKind: HrJourneyKind;
  todayIso: string;
  totalItems: number;
  completedItems: number;
  overdueItems: number;
  existingTemplateKeys: string[];
  presentMilestones: HrJourneyMilestone[];
  presentCategories: HrJourneyCategory[];
  overdueByMilestone: Record<string, number>;
  forbiddenNames: string[];
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

interface RawJourneyRow {
  id: string;
  legal_entity_id: string;
  employee_id: string;
  journey_kind: string;
  milestone: string;
  category: string;
  template_key: string | null;
  title: string;
  description: string | null;
  owner_role: string;
  assigned_user_id: string | null;
  anchor_date: Date | string | null;
  due_on: Date | string | null;
  status: string;
  is_sensitive: boolean;
  sort_order: number;
  completed_at: Date | string | null;
  completed_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export function addIsoDays(baseIso: string, offsetDays: number): string {
  const [y, m, d] = baseIso.split('-').map(Number);
  if (!y || !m || !d) return baseIso;
  const dt = new Date(Date.UTC(y, m - 1, d + offsetDays));
  return dt.toISOString().slice(0, 10);
}

function mapJourneyItem(row: RawJourneyRow, todayIso: string): HrJourneyItemView {
  const dueOn = row.due_on === null ? null : iso(row.due_on);
  const status = row.status as HrJourneyStatus;
  return {
    id: row.id,
    employeeId: row.employee_id,
    legalEntityId: row.legal_entity_id,
    journeyKind: row.journey_kind as HrJourneyKind,
    milestone: row.milestone as HrJourneyMilestone,
    category: row.category as HrJourneyCategory,
    templateKey: row.template_key,
    title: row.title,
    description: row.description,
    ownerRole: row.owner_role as HrJourneyOwnerRole,
    assignedUserId: row.assigned_user_id,
    dueOn,
    isOverdue: status === 'pending' && dueOn !== null && dueOn < todayIso,
    status,
    isSensitive: row.is_sensitive,
    sortOrder: row.sort_order,
    completedAt: row.completed_at === null ? null : new Date(row.completed_at).toISOString(),
    completedBy: row.completed_by,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function buildJourneyListResult(
  employeeId: string,
  journeyKind: HrJourneyKind,
  todayIso: string,
  anchorDate: string | null,
  rows: RawJourneyRow[],
): HrJourneyListResult {
  const items = rows.map((row) => mapJourneyItem(row, todayIso));
  const milestoneOrder = HR_JOURNEY_MILESTONE_BY_KIND[journeyKind];
  const milestoneMap = new Map<HrJourneyMilestone, HrJourneyMilestoneSummary>();
  for (const ms of milestoneOrder) {
    milestoneMap.set(ms, { milestone: ms, total: 0, completed: 0, overdue: 0 });
  }
  let completed = 0;
  let overdue = 0;
  for (const item of items) {
    const bucket = milestoneMap.get(item.milestone);
    if (bucket) {
      bucket.total += 1;
      if (item.status === 'completed') bucket.completed += 1;
      if (item.isOverdue) bucket.overdue += 1;
    }
    if (item.status === 'completed') completed += 1;
    if (item.isOverdue) overdue += 1;
  }
  const total = items.length;
  const progressPct = total === 0 ? 0 : Math.round((completed / total) * 100);
  return {
    employeeId,
    journeyKind,
    todayIso,
    anchorDate,
    total,
    completed,
    overdue,
    progressPct,
    milestones: milestoneOrder.map((ms) => milestoneMap.get(ms)!),
    items,
  };
}

function pickPersistedAnchorDate(
  rows: ReadonlyArray<Pick<RawJourneyRow, 'id' | 'anchor_date' | 'created_at'>>,
): string | null {
  let latestIso: string | null = null;
  let latestTs = -Infinity;
  let latestId = '';
  for (const row of rows) {
    if (row.anchor_date === null) continue;
    const ts = new Date(row.created_at).getTime();
    if (latestIso === null || ts > latestTs || (ts === latestTs && row.id > latestId)) {
      latestIso = iso(row.anchor_date);
      latestTs = ts;
      latestId = row.id;
    }
  }
  return latestIso;
}

async function loadPersistedAnchorDate(
  ctx: QueryContext,
  legalEntityId: string,
  employeeId: string,
  journeyKind: HrJourneyKind,
): Promise<string | null> {
  const row = await ctx.trx
    .selectFrom('ludy_hr.employee_journey_item')
    .select('anchor_date')
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('employee_id', '=', employeeId)
    .where('journey_kind', '=', journeyKind)
    .where(legalEntityScopeSql('legal_entity_id'))
    .where('anchor_date', 'is not', null)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
  return row && row.anchor_date !== null ? iso(row.anchor_date) : null;
}

async function resolveDefaultAnchorDate(
  ctx: QueryContext,
  emp: { id: string; ended_on: Date | string | null },
  journeyKind: HrJourneyKind,
  todayIso: string,
): Promise<string | null> {
  if (journeyKind === 'exit') {
    return emp.ended_on !== null ? iso(emp.ended_on) : null;
  }
  const firstEmployment = await ctx.trx
    .selectFrom('ludy_hr.payroll_employment')
    .select('effective_from')
    .where('org_id', '=', ctx.orgId)
    .where('employee_id', '=', emp.id)
    .orderBy('effective_from', 'asc')
    .limit(1)
    .executeTakeFirst();
  return firstEmployment ? iso(firstEmployment.effective_from) : todayIso;
}

async function requireScopedEmployee(
  ctx: QueryContext,
  employeeId: string,
): Promise<{
  id: string;
  legal_entity_id: string;
  display_name: string;
  ended_on: Date | string | null;
  erased_at: Date | string | null;
}> {
  const emp = await ctx.trx
    .selectFrom('ludy_hr.payroll_employee')
    .select(['id', 'legal_entity_id', 'display_name', 'ended_on', 'erased_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', employeeId)
    .where(legalEntityScopeSql('legal_entity_id'))
    .executeTakeFirst();
  if (!emp) throw employeeNotFound();
  await assertLegalEntityAllowed(ctx, emp.legal_entity_id);
  return emp;
}

async function loadJourneyRows(
  ctx: QueryContext,
  employeeId: string,
  journeyKind: HrJourneyKind,
  onlyNonSensitive: boolean,
): Promise<RawJourneyRow[]> {
  let q = ctx.trx
    .selectFrom('ludy_hr.employee_journey_item')
    .select([
      'id',
      'legal_entity_id',
      'employee_id',
      'journey_kind',
      'milestone',
      'category',
      'template_key',
      'title',
      'description',
      'owner_role',
      'assigned_user_id',
      'anchor_date',
      'due_on',
      'status',
      'is_sensitive',
      'sort_order',
      'completed_at',
      'completed_by',
      'created_at',
      'updated_at',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('employee_id', '=', employeeId)
    .where('journey_kind', '=', journeyKind)
    .where(legalEntityScopeSql('legal_entity_id'))
    .orderBy('sort_order', 'asc')
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .limit(JOURNEY_READ_LIMIT);
  if (onlyNonSensitive) {
    q = q.where('is_sensitive', '=', false);
  }
  return (await q.execute()) as RawJourneyRow[];
}

export const journeyList = defineQuery({
  name: 'hr.journey.list',
  input: zHrJourneyListInput,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrJourneyListResult> => {
    const emp = await requireScopedEmployee(ctx, input.employeeId);
    const todayIso = vietnamDay(new Date());
    const rows = await loadJourneyRows(ctx, input.employeeId, input.journeyKind, false);
    const anchorDate =
      pickPersistedAnchorDate(rows) ??
      (await resolveDefaultAnchorDate(ctx, emp, input.journeyKind, todayIso));
    return buildJourneyListResult(input.employeeId, input.journeyKind, todayIso, anchorDate, rows);
  },
});

export const journeySelfList = defineQuery({
  name: 'hr.journey.self_list',
  input: zHrJourneySelfListInput,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<HrJourneyListResult> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();
    const todayIso = vietnamDay(new Date());
    const empRow = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'ended_on'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', emp.id)
      .executeTakeFirst();
    // Double defense-in-depth with RLS employee_journey_item_select: hide exit steps until ended_on is set.
    if (input.journeyKind === 'exit' && (!empRow || empRow.ended_on === null)) {
      return buildJourneyListResult(emp.id, input.journeyKind, todayIso, null, []);
    }
    // Double defense-in-depth with RLS employee_journey_item_select (is_sensitive = false).
    const rows = await loadJourneyRows(ctx, emp.id, input.journeyKind, true);
    const anchorDate =
      pickPersistedAnchorDate(rows) ??
      (empRow ? await resolveDefaultAnchorDate(ctx, empRow, input.journeyKind, todayIso) : todayIso);
    return buildJourneyListResult(emp.id, input.journeyKind, todayIso, anchorDate, rows);
  },
});

export const journeyCreateFromTemplate = defineCommand({
  name: 'hr.journey.create_from_template',
  input: zHrJourneyCreateFromTemplateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input) => ({ type: 'hr.payroll_employee', id: input.employeeId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'employee_journey_item', [...JOURNEY_INSERT_COLS])],
  handler: async (ctx, input): Promise<HrJourneyCreateFromTemplateResult> => {
    const callerUserId = userOf(ctx.actor);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, input.employeeId);
    const emp = await requireScopedEmployee(ctx, input.employeeId);
    if (emp.erased_at !== null) throw employeeErased();
    const todayIso = vietnamDay(ctx.now);

    const templates = HR_JOURNEY_CLOSED_CATALOG.filter((entry) => entry.journeyKind === input.journeyKind);
    const existingRows = await ctx.trx
      .selectFrom('ludy_hr.employee_journey_item')
      .select(['id', 'template_key', 'anchor_date', 'due_on', 'status', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', emp.legal_entity_id)
      .where('employee_id', '=', emp.id)
      .where('journey_kind', '=', input.journeyKind)
      .execute();
    const existingPersistedAnchor = pickPersistedAnchorDate(existingRows);
    const customAnchorDate = input.anchorDate ?? null;
    const persistedAnchor = existingPersistedAnchor ?? customAnchorDate;
    const anchorDate =
      persistedAnchor ??
      (await resolveDefaultAnchorDate(ctx, emp, input.journeyKind, todayIso));
    const existingKeys = new Set(existingRows.map((r) => r.template_key).filter((k): k is string => k !== null));

    const toInsert = templates.filter((entry) => !existingKeys.has(entry.templateKey));
    if (toInsert.length > 0 && existingRows.length + toInsert.length > JOURNEY_READ_LIMIT) {
      throw journeyLimitReached();
    }
    if (existingPersistedAnchor === null && customAnchorDate !== null && existingRows.length > 0) {
      // Backfill NULL-anchored existing rows so deleting newly inserted items cannot drop the custom anchorDate.
      await ctx.trx
        .updateTable('ludy_hr.employee_journey_item')
        .set({ anchor_date: customAnchorDate, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', emp.legal_entity_id)
        .where('employee_id', '=', emp.id)
        .where('journey_kind', '=', input.journeyKind)
        .where('anchor_date', 'is', null)
        .execute();

      // Also populate missing due_on on pending template rows in a single statement (e.g. exit journeys
      // pre-seeded before ended_on was set) without overwriting any explicit or completed item dates.
      const pendingTemplateBackfills = existingRows.flatMap((row) => {
        if (row.status !== 'pending' || row.due_on !== null || row.template_key === null) return [];
        const entry = HR_JOURNEY_CATALOG_BY_KEY.get(row.template_key);
        if (!entry || entry.journeyKind !== input.journeyKind) return [];
        return [{ key: entry.templateKey, dueOn: addIsoDays(customAnchorDate, entry.offsetDays) }];
      });
      if (pendingTemplateBackfills.length > 0) {
        const dueCase = sql<string>`CASE template_key ${sql.join(
          pendingTemplateBackfills.map((b) => sql`WHEN ${b.key} THEN ${b.dueOn}::date`),
          sql` `,
        )} END`;
        await ctx.trx
          .updateTable('ludy_hr.employee_journey_item')
          .set({ due_on: dueCase, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', emp.legal_entity_id)
          .where('employee_id', '=', emp.id)
          .where('journey_kind', '=', input.journeyKind)
          .where('status', '=', 'pending')
          .where('due_on', 'is', null)
          .where(
            'template_key',
            'in',
            pendingTemplateBackfills.map((b) => b.key),
          )
          .execute();
      }
    }
    let insertedCount = 0;
    if (toInsert.length > 0) {
      const inserted = await ctx.trx
        .insertInto('ludy_hr.employee_journey_item')
        .values(
          toInsert.map((entry) => ({
            org_id: ctx.orgId,
            legal_entity_id: emp.legal_entity_id,
            employee_id: emp.id,
            journey_kind: entry.journeyKind,
            milestone: entry.milestone,
            category: entry.category,
            template_key: entry.templateKey,
            title: input.language === 'en' ? entry.titleEn : entry.titleVi,
            description: input.language === 'en' ? entry.descriptionEn : entry.descriptionVi,
            owner_role: entry.ownerRole,
            assigned_user_id: null,
            anchor_date: persistedAnchor,
            due_on: anchorDate === null ? null : addIsoDays(anchorDate, entry.offsetDays),
            status: 'pending',
            is_sensitive: entry.isSensitive,
            sort_order: entry.sortOrder,
            created_by: callerUserId,
          })),
        )
        .onConflict((oc) =>
          oc
            .columns(['org_id', 'employee_id', 'journey_kind', 'template_key'])
            .where('template_key', 'is not', null)
            .doNothing(),
        )
        .returning('id')
        .execute();
      insertedCount = inserted.length;
    }

    ctx.audit({
      journeyKind: input.journeyKind,
      insertedCount,
      existingCount: existingKeys.size,
      anchorDate,
    });

    return {
      employeeId: emp.id,
      journeyKind: input.journeyKind,
      insertedCount,
      existingCount: existingKeys.size,
    };
  },
});

export const journeyAddItem = defineCommand({
  name: 'hr.journey.add_item',
  input: zHrJourneyAddItemInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input) => ({ type: 'hr.payroll_employee', id: input.employeeId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'employee_journey_item', [...JOURNEY_INSERT_COLS])],
  handler: async (ctx, input): Promise<HrJourneyItemView> => {
    const callerUserId = userOf(ctx.actor);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, input.employeeId);
    const emp = await requireScopedEmployee(ctx, input.employeeId);
    if (emp.erased_at !== null) throw employeeErased();

    let milestone = input.milestone;
    let category = input.category;
    let ownerRole = input.ownerRole;
    let isSensitive = input.isSensitive;
    let templateOffsetDays: number | undefined;
    if (input.templateKey !== undefined) {
      const entry = HR_JOURNEY_CATALOG_BY_KEY.get(input.templateKey);
      if (!entry || entry.journeyKind !== input.journeyKind) {
        throw invalidTemplateKey();
      }
      // Enforce closed-catalog invariants so callers cannot downgrade sensitivity or distort audits.
      if (input.milestone !== entry.milestone || input.category !== entry.category) {
        throw invalidTemplateKey();
      }
      const dup = await ctx.trx
        .selectFrom('ludy_hr.employee_journey_item')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', emp.id)
        .where('journey_kind', '=', input.journeyKind)
        .where('template_key', '=', input.templateKey)
        .executeTakeFirst();
      if (dup) throw templateAlreadyExists();
      milestone = entry.milestone;
      category = entry.category;
      ownerRole = entry.ownerRole;
      isSensitive = entry.isSensitive;
      templateOffsetDays = entry.offsetDays;
    }

    if (input.assignedUserId !== undefined) {
      const member = await ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select('user_id')
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', input.assignedUserId)
        .executeTakeFirst();
      if (!member) throw assigneeNotInOrg();
    }

    const existingCountRow = await ctx.trx
      .selectFrom('ludy_hr.employee_journey_item')
      .select(sql<string>`COUNT(*)::text`.as('cnt'))
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .where('journey_kind', '=', input.journeyKind)
      .executeTakeFirst();
    if (Number(existingCountRow?.cnt ?? 0) >= JOURNEY_READ_LIMIT) {
      throw journeyLimitReached();
    }

    const persistedAnchor = await loadPersistedAnchorDate(
      ctx,
      emp.legal_entity_id,
      emp.id,
      input.journeyKind,
    );
    let dueOn: string | null = input.dueOn ?? null;
    if (dueOn === null && templateOffsetDays !== undefined) {
      const effectiveAnchor =
        persistedAnchor ??
        (await resolveDefaultAnchorDate(ctx, emp, input.journeyKind, vietnamDay(ctx.now)));
      if (effectiveAnchor !== null) {
        dueOn = addIsoDays(effectiveAnchor, templateOffsetDays);
      }
    }

    const row = (await ctx.trx
      .insertInto('ludy_hr.employee_journey_item')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: emp.legal_entity_id,
        employee_id: emp.id,
        journey_kind: input.journeyKind,
        milestone,
        category,
        template_key: input.templateKey ?? null,
        title: input.title,
        description: input.description ?? null,
        owner_role: ownerRole,
        assigned_user_id: input.assignedUserId ?? null,
        anchor_date: persistedAnchor,
        due_on: dueOn,
        status: 'pending',
        is_sensitive: isSensitive,
        sort_order: input.sortOrder,
        created_by: callerUserId,
      })
      .returning([
        'id',
        'legal_entity_id',
        'employee_id',
        'journey_kind',
        'milestone',
        'category',
        'template_key',
        'title',
        'description',
        'owner_role',
        'assigned_user_id',
        'anchor_date',
        'due_on',
        'status',
        'is_sensitive',
        'sort_order',
        'completed_at',
        'completed_by',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow()) as RawJourneyRow;

    // Zero PII in WORM audit_event: omit raw free-text title and description.
    ctx.audit({
      itemId: row.id,
      journeyKind: row.journey_kind,
      milestone: row.milestone,
      category: row.category,
      ownerRole: row.owner_role,
      isSensitive: row.is_sensitive,
      templateKey: row.template_key,
    });

    return mapJourneyItem(row, vietnamDay(ctx.now));
  },
});

export const journeyCompleteItem = defineCommand({
  name: 'hr.journey.complete_item',
  input: zHrJourneyItemRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input) => ({ type: 'hr.employee_journey_item', id: input.itemId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'employee_journey_item', ['status', 'completed_at', 'completed_by', 'updated_at'])],
  handler: async (ctx, input): Promise<HrJourneyItemActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_hr.employee_journey_item')
      .select(['id', 'legal_entity_id', 'journey_kind', 'milestone', 'category', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .where(legalEntityScopeSql('legal_entity_id'))
      .executeTakeFirst();
    if (!existing) throw journeyItemNotFound();
    await assertLegalEntityAllowed(ctx, existing.legal_entity_id);

    if (existing.status !== 'completed') {
      await ctx.trx
        .updateTable('ludy_hr.employee_journey_item')
        .set({
          status: 'completed',
          completed_at: ctx.now,
          completed_by: callerUserId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .where('status', '!=', 'completed')
        .execute();
    }

    ctx.audit({
      journeyKind: existing.journey_kind,
      milestone: existing.milestone,
      category: existing.category,
      status: 'completed',
    });

    return { itemId: existing.id, status: 'completed' };
  },
});

export const journeyReopenItem = defineCommand({
  name: 'hr.journey.reopen_item',
  input: zHrJourneyItemRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input) => ({ type: 'hr.employee_journey_item', id: input.itemId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'employee_journey_item', ['status', 'completed_at', 'completed_by', 'updated_at'])],
  handler: async (ctx, input): Promise<HrJourneyItemActionResult> => {
    userOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_hr.employee_journey_item')
      .select(['id', 'legal_entity_id', 'journey_kind', 'milestone', 'category', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .where(legalEntityScopeSql('legal_entity_id'))
      .executeTakeFirst();
    if (!existing) throw journeyItemNotFound();
    await assertLegalEntityAllowed(ctx, existing.legal_entity_id);

    if (existing.status !== 'pending') {
      await ctx.trx
        .updateTable('ludy_hr.employee_journey_item')
        .set({
          status: 'pending',
          completed_at: null,
          completed_by: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .where('status', '=', 'completed')
        .execute();
    }

    ctx.audit({
      journeyKind: existing.journey_kind,
      milestone: existing.milestone,
      category: existing.category,
      status: 'pending',
    });

    return { itemId: existing.id, status: 'pending' };
  },
});

export const journeyRemoveItem = defineCommand({
  name: 'hr.journey.remove_item',
  input: zHrJourneyItemRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input) => ({ type: 'hr.employee_journey_item', id: input.itemId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'employee_journey_item', ['id'])],
  handler: async (ctx, input): Promise<HrJourneyItemActionResult> => {
    userOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_hr.employee_journey_item')
      .select(['id', 'legal_entity_id', 'journey_kind', 'milestone', 'category'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .where(legalEntityScopeSql('legal_entity_id'))
      .executeTakeFirst();
    if (!existing) throw journeyItemNotFound();
    await assertLegalEntityAllowed(ctx, existing.legal_entity_id);

    await ctx.trx
      .deleteFrom('ludy_hr.employee_journey_item')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      journeyKind: existing.journey_kind,
      milestone: existing.milestone,
      category: existing.category,
      status: 'removed',
    });

    return { itemId: existing.id, status: 'removed' };
  },
});

export const journeyAiAuditSource = defineQuery({
  name: 'hr.journey.ai_audit_source',
  input: zHrJourneyAiAuditInput,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrJourneyAiAuditSource> => {
    userOf(ctx.actor);
    const emp = await requireScopedEmployee(ctx, input.employeeId);
    const todayIso = vietnamDay(new Date());

    const [rows, { rows: aiRows }] = await Promise.all([
      loadJourneyRows(ctx, emp.id, input.journeyKind, false),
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

    const items = rows.map((r) => mapJourneyItem(r, todayIso));
    const milestoneSet = new Set<HrJourneyMilestone>();
    const categorySet = new Set<HrJourneyCategory>();
    const templateKeys: string[] = [];
    const overdueByMilestone: Record<string, number> = {};
    let completedItems = 0;
    let overdueItems = 0;

    for (const item of items) {
      milestoneSet.add(item.milestone);
      categorySet.add(item.category);
      if (item.templateKey !== null) templateKeys.push(item.templateKey);
      if (item.status === 'completed') completedItems += 1;
      if (item.isOverdue) {
        overdueItems += 1;
        overdueByMilestone[item.milestone] = (overdueByMilestone[item.milestone] ?? 0) + 1;
      }
    }

    const forbiddenNames: string[] = [];
    if (emp.erased_at === null && emp.display_name.trim().length >= 2) {
      forbiddenNames.push(emp.display_name.trim());
    }

    return {
      employeeId: emp.id,
      journeyKind: input.journeyKind,
      todayIso,
      totalItems: items.length,
      completedItems,
      overdueItems,
      existingTemplateKeys: templateKeys,
      presentMilestones: [...milestoneSet],
      presentCategories: [...categorySet],
      overdueByMilestone,
      forbiddenNames,
      aiStopped: aiRows[0]?.ai_stopped === true,
      aiBudgetSpent: aiRows[0]?.budget_spent === true,
    };
  },
});

export const journeyAiAuditRecord = defineCommand({
  name: 'hr.journey.ai_audit',
  input: zHrJourneyAiAuditRecordInput,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.payroll_employee', id: input.employeeId }),
  handler: async (ctx, input): Promise<{ ok: true }> => {
    await requireScopedEmployee(ctx, input.employeeId);
    const aiStatus: HrJourneyAiState = (HR_JOURNEY_AI_STATES as readonly string[]).includes(input.aiStatus)
      ? input.aiStatus
      : 'failed';
    ctx.audit({
      journeyKind: input.journeyKind,
      aiStatus,
      totalItems: input.totalItems,
      completedItems: input.completedItems,
      overdueItems: input.overdueItems,
      missingCategoryCount: input.missingCategoryCount,
      proposedCount: input.proposedCount,
    });
    return { ok: true };
  },
});

export const hrJourneyCommands = [
  journeyCreateFromTemplate,
  journeyAddItem,
  journeyCompleteItem,
  journeyReopenItem,
  journeyRemoveItem,
  journeyAiAuditRecord,
];

export const hrJourneyQueries = [
  journeyList,
  journeySelfList,
  journeyAiAuditSource,
];
