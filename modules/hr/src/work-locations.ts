// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 38A S38A-1 (#9861): Multi-branch work locations, shift staffing targets,
// and branch-manager scoping helpers.
// Zero-setup SME default: an org with 0 work locations runs single-location shifts unchanged.
import { sql } from 'kysely';
import { memberProfiles } from '@ludy/kernel';
import {
  tableWrite,
  zHrShiftStaffingTargetArchive,
  zHrShiftStaffingTargetList,
  zHrShiftStaffingTargetUpsert,
  zHrWorkLocationArchive,
  zHrWorkLocationCreate,
  zHrWorkLocationList,
  zHrWorkLocationSetManager,
  zHrWorkLocationUpdate,
  type HrShiftStaffingTargetArchive,
  type HrShiftStaffingTargetList,
  type HrShiftStaffingTargetListResult,
  type HrShiftStaffingTargetUpsert,
  type HrShiftStaffingTargetView,
  type HrWorkLocationArchive,
  type HrWorkLocationCreate,
  type HrWorkLocationList,
  type HrWorkLocationListResult,
  type HrWorkLocationSetManager,
  type HrWorkLocationUpdate,
  type HrWorkLocationView,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { MANAGERS, memberLabel, resolveEntity, resolveWorkLocation, userOf } from './employees.ts';
import { STAFF_ROLES } from './leave-requests.ts';
import { hrManifest } from './manifest.ts';
import { loadDepartmentNameMap } from './stage6b-shared.ts';

type Trx = QueryContext['trx'];

const locationNotFound = () =>
  new DomainError('HR_WORK_LOCATION_NOT_FOUND', 404, 'Không tìm thấy chi nhánh / địa điểm làm việc này');
const locationArchived = () =>
  new DomainError('HR_WORK_LOCATION_ARCHIVED', 409, 'Chi nhánh này đã được lưu trữ nên không thể chỉnh sửa');
const locationCodeTaken = () =>
  new DomainError('HR_WORK_LOCATION_CODE_TAKEN', 409, 'Pháp nhân này đã có chi nhánh với mã đó');
const staffingTargetNotFound = () =>
  new DomainError('HR_STAFFING_TARGET_NOT_FOUND', 404, 'Không tìm thấy định biên nhân sự cho ca này');
const staffingTargetArchived = () =>
  new DomainError('HR_STAFFING_TARGET_ARCHIVED', 409, 'Định biên nhân sự này đã được lưu trữ');
const staffingTargetDuplicate = () =>
  new DomainError('HR_STAFFING_TARGET_DUPLICATE', 409, 'Đã tồn tại định biên nhân sự đang hoạt động cho tổ hợp chi nhánh, phòng ban, ca và thứ này');
const forbiddenLocationManage = () =>
  new DomainError('FORBIDDEN', 403, 'Chỉ quản lý chi nhánh hoặc quản trị viên nhân sự mới được thao tác mục này');

function isPgUniqueConstraint(error: unknown, constraint: string): boolean {
  const pg = error as { code?: string; constraint?: string };
  return pg?.code === '23505' && pg?.constraint === constraint;
}

function isoTs(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function isoTsNullable(value: Date | string | null | undefined): string | null {
  return value ? isoTs(value) : null;
}

export async function loadManagedLocationSet(
  trx: Trx,
  orgId: string,
  userId: string,
): Promise<Array<{ id: string; legal_entity_id: string }>> {
  return trx
    .selectFrom('ludy_hr.work_location')
    .select(['id', 'legal_entity_id'])
    .where('org_id', '=', orgId)
    .where('manager_user_id', '=', userId)
    .where('archived_at', 'is', null)
    .orderBy('id', 'asc')
    .execute();
}

export async function isActiveLocationManager(
  trx: Trx,
  orgId: string,
  workLocationId: string,
): Promise<boolean> {
  const { rows } = await sql<{ allowed: boolean }>`
    SELECT ludy_hr.is_active_location_manager(${orgId}::uuid, ${workLocationId}::uuid) AS allowed
  `.execute(trx);
  return Boolean(rows[0]?.allowed);
}

export async function loadWorkLocationLabels(
  trx: Trx,
  orgId: string,
  locationIds: readonly (string | null | undefined)[],
): Promise<Map<string, { code: string; name: string }>> {
  const unique = [...new Set(locationIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
  if (unique.length === 0) return new Map();
  const rows = await trx
    .selectFrom('ludy_hr.work_location')
    .select(['id', 'code', 'name'])
    .where('org_id', '=', orgId)
    .where('id', 'in', unique)
    .execute();
  return new Map(rows.map((r) => [r.id, { code: r.code, name: r.name }]));
}

async function assertValidLocationManagerUser(trx: Trx, orgId: string, managerUserId: string): Promise<void> {
  const member = await trx
    .selectFrom('ludy_kernel.tenant_member')
    .select('role')
    .where('org_id', '=', orgId)
    .where('user_id', '=', managerUserId)
    .executeTakeFirst();
  if (!member) {
    throw new DomainError('HR_MEMBER_NOT_FOUND', 404, 'Không tìm thấy thành viên này trong tổ chức');
  }
  if (member.role === 'viewer') {
    throw new DomainError('HR_MEMBER_ROLE_VIEWER', 422, 'Người xem (viewer) không thể làm quản lý chi nhánh');
  }
}

async function toWorkLocationViews(
  trx: Trx,
  rows: readonly {
    id: string;
    legal_entity_id: string;
    code: string;
    name: string;
    address: string | null;
    manager_user_id: string | null;
    archived_at: Date | string | null;
    created_at: Date | string;
    updated_at: Date | string;
  }[],
): Promise<HrWorkLocationView[]> {
  if (rows.length === 0) return [];
  const managerIds = rows.map((r) => r.manager_user_id).filter((id): id is string => id !== null);
  const profiles = await memberProfiles(trx, managerIds);
  return rows.map((r) => ({
    id: r.id,
    legalEntityId: r.legal_entity_id,
    code: r.code,
    name: r.name,
    address: r.address,
    managerUserId: r.manager_user_id,
    managerName: memberLabel(r.manager_user_id ? profiles.get(r.manager_user_id) : undefined),
    archivedAt: isoTsNullable(r.archived_at),
    createdAt: isoTs(r.created_at),
    updatedAt: isoTs(r.updated_at),
  }));
}

async function toStaffingTargetViews(
  trx: Trx,
  orgId: string,
  legalEntityId: string,
  rows: readonly {
    id: string;
    legal_entity_id: string;
    work_location_id: string | null;
    department_id: string | null;
    shift_template_id: string;
    day_of_week: number | null;
    min_headcount: number;
    target_headcount: number;
    archived_at: Date | string | null;
    created_at: Date | string;
    updated_at: Date | string;
  }[],
): Promise<HrShiftStaffingTargetView[]> {
  if (rows.length === 0) return [];
  const tplIds = [...new Set(rows.map((r) => r.shift_template_id))];
  const deptIds = [...new Set(rows.map((r) => r.department_id).filter((id): id is string => id !== null))];
  const [locLabels, deptMap, tplRows] = await Promise.all([
    loadWorkLocationLabels(trx, orgId, rows.map((r) => r.work_location_id)),
    loadDepartmentNameMap(trx, orgId, deptIds),
    trx
      .selectFrom('ludy_hr.shift_template')
      .select(['id', 'code', 'name'])
      .where('org_id', '=', orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('id', 'in', tplIds)
      .execute(),
  ]);
  const tplMap = new Map(tplRows.map((t) => [t.id, { code: t.code, name: t.name }]));

  return rows.map((r) => {
    const loc = r.work_location_id ? locLabels.get(r.work_location_id) : undefined;
    const dept = r.department_id ? deptMap.get(r.department_id) : undefined;
    const tpl = tplMap.get(r.shift_template_id);
    return {
      id: r.id,
      legalEntityId: r.legal_entity_id,
      workLocationId: r.work_location_id,
      workLocationCode: loc?.code ?? null,
      workLocationName: loc?.name ?? null,
      departmentId: r.department_id,
      departmentName: dept?.name ?? null,
      shiftTemplateId: r.shift_template_id,
      shiftCode: tpl?.code ?? '',
      shiftName: tpl?.name ?? '',
      dayOfWeek: r.day_of_week,
      minHeadcount: r.min_headcount,
      targetHeadcount: r.target_headcount,
      archivedAt: isoTsNullable(r.archived_at),
      createdAt: isoTs(r.created_at),
      updatedAt: isoTs(r.updated_at),
    };
  });
}

// ---------------------------------------------------------------------------
// Work Location Commands & Queries
// ---------------------------------------------------------------------------

export const workLocationList = defineQuery({
  name: 'hr.workLocation.list',
  input: zHrWorkLocationList,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input: HrWorkLocationList): Promise<HrWorkLocationListResult> => {
    const callerUserId = userOf(ctx.actor);
    const parsed = zHrWorkLocationList.parse(input);
    const isAdmin = ctx.role === 'owner' || ctx.role === 'admin';

    let legalEntityId: string;
    if (parsed.legalEntityId) {
      legalEntityId = await resolveEntity(ctx, parsed.legalEntityId);
    } else if (!isAdmin) {
      const managed = await loadManagedLocationSet(ctx.trx, ctx.orgId, callerUserId);
      legalEntityId = managed[0]?.legal_entity_id ?? (await resolveEntity(ctx, undefined));
    } else {
      legalEntityId = await resolveEntity(ctx, undefined);
    }

    let q = ctx.trx
      .selectFrom('ludy_hr.work_location')
      .select([
        'id',
        'legal_entity_id',
        'code',
        'name',
        'address',
        'manager_user_id',
        'archived_at',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId);
    if (!isAdmin || !parsed.includeArchived) {
      q = q.where('archived_at', 'is', null);
    }
    const rows = await q
      .orderBy(sql`archived_at IS NOT NULL`, 'asc')
      .orderBy('code', 'asc')
      .orderBy('id', 'asc')
      .execute();

    const locations = await toWorkLocationViews(ctx.trx, rows);
    return { legalEntityId, locations };
  },
});

export const workLocationCreate = defineCommand({
  name: 'hr.workLocation.create',
  input: zHrWorkLocationCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'work_location', [
      'org_id',
      'id',
      'legal_entity_id',
      'code',
      'name',
      'address',
      'manager_user_id',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrWorkLocationCreate): Promise<HrWorkLocationView> => {
    userOf(ctx.actor);
    const parsed = zHrWorkLocationCreate.parse(input);
    const legalEntityId = await resolveEntity(ctx, parsed.legalEntityId);
    const managerUserId = parsed.managerUserId ?? null;
    if (managerUserId !== null) {
      await assertValidLocationManagerUser(ctx.trx, ctx.orgId, managerUserId);
    }
    let inserted;
    try {
      inserted = await ctx.trx
        .insertInto('ludy_hr.work_location')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: legalEntityId,
          code: parsed.code,
          name: parsed.name,
          address: parsed.address ?? null,
          manager_user_id: managerUserId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (error) {
      if (isPgUniqueConstraint(error, 'work_location_entity_code_uq')) throw locationCodeTaken();
      throw error;
    }

    ctx.audit({
      locationId: inserted.id,
      legalEntityId,
      code: inserted.code,
      managerUserId: inserted.manager_user_id,
    });
    const [view] = await toWorkLocationViews(ctx.trx, [inserted]);
    return view!;
  },
});

export const workLocationUpdate = defineCommand({
  name: 'hr.workLocation.update',
  input: zHrWorkLocationUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: HrWorkLocationUpdate) => ({ type: 'hr.work_location', id: input.locationId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'work_location', ['code', 'name', 'address', 'updated_at']),
  ],
  handler: async (ctx, input: HrWorkLocationUpdate): Promise<HrWorkLocationView> => {
    userOf(ctx.actor);
    const parsed = zHrWorkLocationUpdate.parse(input);
    const found = await ctx.trx
      .selectFrom('ludy_hr.work_location')
      .select(['id', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.locationId)
      .forUpdate()
      .executeTakeFirst();
    if (!found) throw locationNotFound();
    if (found.archived_at !== null) throw locationArchived();

    let updated;
    try {
      updated = await ctx.trx
        .updateTable('ludy_hr.work_location')
        .set({
          ...(parsed.code === undefined ? {} : { code: parsed.code }),
          ...(parsed.name === undefined ? {} : { name: parsed.name }),
          ...(parsed.address === undefined ? {} : { address: parsed.address }),
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', parsed.locationId)
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (error) {
      if (isPgUniqueConstraint(error, 'work_location_entity_code_uq')) throw locationCodeTaken();
      throw error;
    }

    const changed: string[] = [];
    if (parsed.code !== undefined) changed.push('code');
    if (parsed.name !== undefined) changed.push('name');
    if (parsed.address !== undefined) changed.push('address');
    ctx.audit({ locationId: updated.id, changed });

    const [view] = await toWorkLocationViews(ctx.trx, [updated]);
    return view!;
  },
});

export const workLocationArchive = defineCommand({
  name: 'hr.workLocation.archive',
  input: zHrWorkLocationArchive,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: HrWorkLocationArchive) => ({ type: 'hr.work_location', id: input.locationId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'work_location', ['archived_at', 'updated_at'])],
  handler: async (ctx, input: HrWorkLocationArchive): Promise<HrWorkLocationView> => {
    userOf(ctx.actor);
    const parsed = zHrWorkLocationArchive.parse(input);
    const found = await ctx.trx
      .selectFrom('ludy_hr.work_location')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.locationId)
      .forUpdate()
      .executeTakeFirst();
    if (!found) throw locationNotFound();
    if (found.archived_at !== null) {
      ctx.audit({ locationId: found.id, alreadyArchived: true });
      const [view] = await toWorkLocationViews(ctx.trx, [found]);
      return view!;
    }
    const updated = await ctx.trx
      .updateTable('ludy_hr.work_location')
      .set({ archived_at: ctx.now, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.locationId)
      .returningAll()
      .executeTakeFirstOrThrow();
    ctx.audit({ locationId: updated.id, alreadyArchived: false });
    const [view] = await toWorkLocationViews(ctx.trx, [updated]);
    return view!;
  },
});

export const workLocationSetManager = defineCommand({
  name: 'hr.workLocation.setManager',
  input: zHrWorkLocationSetManager,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: HrWorkLocationSetManager) => ({ type: 'hr.work_location', id: input.locationId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'work_location', ['manager_user_id', 'updated_at'])],
  handler: async (ctx, input: HrWorkLocationSetManager): Promise<HrWorkLocationView> => {
    userOf(ctx.actor);
    const parsed = zHrWorkLocationSetManager.parse(input);
    const found = await ctx.trx
      .selectFrom('ludy_hr.work_location')
      .select(['id', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.locationId)
      .forUpdate()
      .executeTakeFirst();
    if (!found) throw locationNotFound();
    if (found.archived_at !== null) throw locationArchived();
    if (parsed.managerUserId !== null) {
      await assertValidLocationManagerUser(ctx.trx, ctx.orgId, parsed.managerUserId);
    }
    const updated = await ctx.trx
      .updateTable('ludy_hr.work_location')
      .set({ manager_user_id: parsed.managerUserId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.locationId)
      .returningAll()
      .executeTakeFirstOrThrow();
    ctx.audit({ locationId: updated.id, managerUserId: updated.manager_user_id });
    const [view] = await toWorkLocationViews(ctx.trx, [updated]);
    return view!;
  },
});

// ---------------------------------------------------------------------------
// Shift Staffing Targets Commands & Queries
// ---------------------------------------------------------------------------

export const shiftStaffingTargetList = defineQuery({
  name: 'hr.shift.staffingTarget.list',
  input: zHrShiftStaffingTargetList,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input: HrShiftStaffingTargetList): Promise<HrShiftStaffingTargetListResult> => {
    const callerUserId = userOf(ctx.actor);
    const parsed = zHrShiftStaffingTargetList.parse(input);
    const isAdmin = ctx.role === 'owner' || ctx.role === 'admin';

    const managedLocs = isAdmin ? [] : await loadManagedLocationSet(ctx.trx, ctx.orgId, callerUserId);
    const managedLocIds = new Set(managedLocs.map((l) => l.id));
    if (!isAdmin && managedLocIds.size === 0) {
      throw forbiddenLocationManage();
    }

    let legalEntityId: string;
    const requestedManagedLoc = parsed.workLocationId
      ? managedLocs.find((l) => l.id === parsed.workLocationId)
      : undefined;
    if (parsed.legalEntityId) {
      legalEntityId = await resolveEntity(ctx, parsed.legalEntityId);
      if (parsed.workLocationId) {
        if (!isAdmin) {
          if (!requestedManagedLoc) throw forbiddenLocationManage();
          if (requestedManagedLoc.legal_entity_id !== legalEntityId) {
            throw new DomainError('HR_WORK_LOCATION_WRONG_ENTITY', 422, 'Chi nhánh không thuộc pháp nhân đã chọn');
          }
        } else {
          const exists = await ctx.trx
            .selectFrom('ludy_hr.work_location')
            .select('id')
            .where('org_id', '=', ctx.orgId)
            .where('legal_entity_id', '=', legalEntityId)
            .where('id', '=', parsed.workLocationId)
            .executeTakeFirst();
          if (!exists) throw locationNotFound();
        }
      }
    } else if (isAdmin && parsed.workLocationId) {
      const locRow = await ctx.trx
        .selectFrom('ludy_hr.work_location')
        .select(['id', 'legal_entity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', parsed.workLocationId)
        .executeTakeFirst();
      if (!locRow) throw locationNotFound();
      legalEntityId = locRow.legal_entity_id;
    } else if (!isAdmin && parsed.workLocationId) {
      if (!requestedManagedLoc) throw forbiddenLocationManage();
      legalEntityId = requestedManagedLoc.legal_entity_id;
    } else if (!isAdmin && managedLocs.length > 0) {
      legalEntityId = managedLocs[0]!.legal_entity_id;
    } else {
      legalEntityId = await resolveEntity(ctx, undefined);
    }

    let q = ctx.trx
      .selectFrom('ludy_hr.shift_staffing_target')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId);
    if (parsed.workLocationId) {
      q = q.where('work_location_id', '=', parsed.workLocationId);
    } else if (!isAdmin) {
      q = q.where('work_location_id', 'in', [...managedLocIds]);
    }
    if (parsed.departmentId) {
      q = q.where('department_id', '=', parsed.departmentId);
    }
    if (parsed.shiftTemplateId) {
      q = q.where('shift_template_id', '=', parsed.shiftTemplateId);
    }
    if (!parsed.includeArchived) {
      q = q.where('archived_at', 'is', null);
    }

    const rows = await q
      .orderBy(sql`archived_at IS NOT NULL`, 'asc')
      .orderBy('work_location_id', 'asc')
      .orderBy('shift_template_id', 'asc')
      .orderBy('day_of_week', 'asc')
      .orderBy('id', 'asc')
      .execute();

    const targets = await toStaffingTargetViews(ctx.trx, ctx.orgId, legalEntityId, rows);
    return { legalEntityId, targets };
  },
});

export const shiftStaffingTargetUpsert = defineCommand({
  name: 'hr.shift.staffingTarget.upsert',
  input: zHrShiftStaffingTargetUpsert,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: HrShiftStaffingTargetUpsert) =>
    input.targetId ? { type: 'hr.shift_staffing_target', id: input.targetId } : null,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'shift_staffing_target', [
      'org_id',
      'id',
      'legal_entity_id',
      'work_location_id',
      'department_id',
      'shift_template_id',
      'day_of_week',
      'min_headcount',
      'target_headcount',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrShiftStaffingTargetUpsert): Promise<HrShiftStaffingTargetView> => {
    const callerUserId = userOf(ctx.actor);
    const parsed = zHrShiftStaffingTargetUpsert.parse(input);
    const isAdmin = ctx.role === 'owner' || ctx.role === 'admin';

    const workLocationId = parsed.workLocationId ?? null;
    const departmentId = parsed.departmentId ?? null;
    const dayOfWeek = parsed.dayOfWeek ?? null;

    if (!isAdmin) {
      if (workLocationId === null) {
        throw forbiddenLocationManage();
      }
      const allowed = await isActiveLocationManager(ctx.trx, ctx.orgId, workLocationId);
      if (!allowed) {
        throw forbiddenLocationManage();
      }
    }

    let existingById:
      | {
          id: string;
          legal_entity_id: string;
          work_location_id: string | null;
          archived_at: Date | null;
        }
      | undefined;

    if (parsed.targetId) {
      existingById = await ctx.trx
        .selectFrom('ludy_hr.shift_staffing_target')
        .select(['id', 'legal_entity_id', 'work_location_id', 'archived_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', parsed.targetId)
        .forUpdate()
        .executeTakeFirst();
      if (!existingById) throw staffingTargetNotFound();
      if (existingById.archived_at !== null) throw staffingTargetArchived();
      if (!isAdmin) {
        if (
          existingById.work_location_id === null ||
          !(await isActiveLocationManager(ctx.trx, ctx.orgId, existingById.work_location_id))
        ) {
          throw forbiddenLocationManage();
        }
      }
    }

    let legalEntityId: string;
    if (existingById) {
      legalEntityId = existingById.legal_entity_id;
      if (parsed.legalEntityId && parsed.legalEntityId !== legalEntityId) {
        throw new DomainError('FORBIDDEN', 403, 'Định biên không thuộc pháp nhân đã chọn');
      }
    } else if (parsed.legalEntityId) {
      legalEntityId = await resolveEntity(ctx, parsed.legalEntityId);
    } else if (workLocationId !== null) {
      const locRow = await ctx.trx
        .selectFrom('ludy_hr.work_location')
        .select(['legal_entity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', workLocationId)
        .executeTakeFirst();
      if (!locRow) throw locationNotFound();
      legalEntityId = locRow.legal_entity_id;
    } else {
      const managed = isAdmin ? [] : await loadManagedLocationSet(ctx.trx, ctx.orgId, callerUserId);
      legalEntityId = managed[0]?.legal_entity_id ?? (await resolveEntity(ctx, undefined));
    }

    await sql`
      SELECT pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(${`hr.staffing_target:${ctx.orgId}:${legalEntityId}`}, 0)
      )
    `.execute(ctx.trx);

    if (workLocationId !== null) {
      await resolveWorkLocation(ctx.trx, ctx.orgId, workLocationId, legalEntityId);
    }

    if (departmentId !== null) {
      const dept = await ctx.trx
        .selectFrom('ludy_hr.department')
        .select(['id', 'legal_entity_id', 'archived_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', departmentId)
        .executeTakeFirst();
      if (!dept) {
        throw new DomainError('HR_DEPARTMENT_NOT_FOUND', 404, 'Không tìm thấy phòng ban này');
      }
      if (dept.legal_entity_id !== legalEntityId) {
        throw new DomainError('HR_DEPARTMENT_WRONG_ENTITY', 422, 'Phòng ban không thuộc pháp nhân đã chọn');
      }
      if (dept.archived_at !== null) {
        throw new DomainError('HR_DEPARTMENT_ARCHIVED', 409, 'Phòng ban này đã được lưu trữ');
      }
    }

    const tpl = await ctx.trx
      .selectFrom('ludy_hr.shift_template')
      .select(['id', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('id', '=', parsed.shiftTemplateId)
      .executeTakeFirst();
    if (!tpl) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy mẫu ca làm việc');
    }
    if (tpl.archived_at !== null) {
      throw new DomainError('HR_SHIFT_TEMPLATE_ARCHIVED', 409, 'Không thể cấu hình định biên cho mẫu ca đã lưu trữ');
    }

    let saved;
    let action: 'created' | 'updated';
    try {
      if (existingById) {
        action = 'updated';
        saved = await ctx.trx
          .updateTable('ludy_hr.shift_staffing_target')
          .set({
            work_location_id: workLocationId,
            department_id: departmentId,
            shift_template_id: parsed.shiftTemplateId,
            day_of_week: dayOfWeek,
            min_headcount: parsed.minHeadcount,
            target_headcount: parsed.targetHeadcount,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existingById.id)
          .returningAll()
          .executeTakeFirstOrThrow();
      } else {
        let naturalQ = ctx.trx
          .selectFrom('ludy_hr.shift_staffing_target')
          .select(['id'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', legalEntityId)
          .where('shift_template_id', '=', parsed.shiftTemplateId)
          .where('archived_at', 'is', null);
        naturalQ =
          workLocationId === null
            ? naturalQ.where('work_location_id', 'is', null)
            : naturalQ.where('work_location_id', '=', workLocationId);
        naturalQ =
          departmentId === null
            ? naturalQ.where('department_id', 'is', null)
            : naturalQ.where('department_id', '=', departmentId);
        naturalQ =
          dayOfWeek === null
            ? naturalQ.where('day_of_week', 'is', null)
            : naturalQ.where('day_of_week', '=', dayOfWeek);
        const naturalExisting = await naturalQ.forUpdate().executeTakeFirst();

        if (naturalExisting) {
          action = 'updated';
          saved = await ctx.trx
            .updateTable('ludy_hr.shift_staffing_target')
            .set({
              min_headcount: parsed.minHeadcount,
              target_headcount: parsed.targetHeadcount,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', naturalExisting.id)
            .returningAll()
            .executeTakeFirstOrThrow();
        } else {
          action = 'created';
          saved = await ctx.trx
            .insertInto('ludy_hr.shift_staffing_target')
            .values({
              org_id: ctx.orgId,
              legal_entity_id: legalEntityId,
              work_location_id: workLocationId,
              department_id: departmentId,
              shift_template_id: parsed.shiftTemplateId,
              day_of_week: dayOfWeek,
              min_headcount: parsed.minHeadcount,
              target_headcount: parsed.targetHeadcount,
              created_at: ctx.now,
              updated_at: ctx.now,
            })
            .returningAll()
            .executeTakeFirstOrThrow();
        }
      }
    } catch (error) {
      if (isPgUniqueConstraint(error, 'shift_staffing_target_active_uq')) {
        throw staffingTargetDuplicate();
      }
      throw error;
    }

    ctx.audit({
      targetId: saved.id,
      legalEntityId,
      workLocationId: saved.work_location_id,
      departmentId: saved.department_id,
      shiftTemplateId: saved.shift_template_id,
      dayOfWeek: saved.day_of_week,
      minHeadcount: saved.min_headcount,
      targetHeadcount: saved.target_headcount,
      action,
    });

    const [view] = await toStaffingTargetViews(ctx.trx, ctx.orgId, legalEntityId, [saved]);
    return view!;
  },
});

export const shiftStaffingTargetArchive = defineCommand({
  name: 'hr.shift.staffingTarget.archive',
  input: zHrShiftStaffingTargetArchive,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: HrShiftStaffingTargetArchive) => ({ type: 'hr.shift_staffing_target', id: input.targetId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'shift_staffing_target', ['archived_at', 'updated_at'])],
  handler: async (ctx, input: HrShiftStaffingTargetArchive): Promise<HrShiftStaffingTargetView> => {
    const callerUserId = userOf(ctx.actor);
    const parsed = zHrShiftStaffingTargetArchive.parse(input);
    const isAdmin = ctx.role === 'owner' || ctx.role === 'admin';

    if (!isAdmin) {
      const managed = await loadManagedLocationSet(ctx.trx, ctx.orgId, callerUserId);
      if (managed.length === 0) throw forbiddenLocationManage();
    }

    const found = await ctx.trx
      .selectFrom('ludy_hr.shift_staffing_target')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.targetId)
      .forUpdate()
      .executeTakeFirst();
    if (!found) {
      throw staffingTargetNotFound();
    }
    if (!isAdmin) {
      if (
        found.work_location_id === null ||
        !(await isActiveLocationManager(ctx.trx, ctx.orgId, found.work_location_id))
      ) {
        throw forbiddenLocationManage();
      }
    }

    if (found.archived_at !== null) {
      ctx.audit({ targetId: found.id, alreadyArchived: true });
      const [view] = await toStaffingTargetViews(ctx.trx, ctx.orgId, found.legal_entity_id, [found]);
      return view!;
    }

    const updated = await ctx.trx
      .updateTable('ludy_hr.shift_staffing_target')
      .set({ archived_at: ctx.now, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', found.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({ targetId: updated.id, alreadyArchived: false });
    const [view] = await toStaffingTargetViews(ctx.trx, ctx.orgId, updated.legal_entity_id, [updated]);
    return view!;
  },
});

export const hrWorkLocationCommands = [
  workLocationCreate,
  workLocationUpdate,
  workLocationArchive,
  workLocationSetManager,
  shiftStaffingTargetUpsert,
  shiftStaffingTargetArchive,
];

export const hrWorkLocationQueries = [workLocationList, shiftStaffingTargetList];
