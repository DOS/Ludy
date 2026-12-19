// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 39A S39A-1 (#10359, docs/plan/payroll.md section 38):
// Attendance bonus (Chuyen can) policy CRUD commands and sensitive list query
// (`ludy_hr.attendance_bonus_policy`).
//
// Zero raw VND amounts ever enter `ctx.audit` (audit rows reach the WORM archive).
// All monetary arithmetic uses `decimal.js` (`@ludy/l10n-vn`), never JS numbers.
import { sql } from 'kysely';
import { money } from '@ludy/l10n-vn';
import {
  tableWrite,
  zHrAttendanceBonusPolicyCreate,
  zHrAttendanceBonusPolicyList,
  zHrAttendanceBonusPolicyRef,
  zHrAttendanceBonusPolicyUpdate,
  type HrAttendanceBonusPolicyActionResult,
  type HrAttendanceBonusPolicyView,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { MANAGERS, userOf } from './employees.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso } from './payroll-dates.ts';
import { normalizeStage8cInputMoney } from './payroll-run.ts';
import { isoTimestamp } from './stage6b-shared.ts';

const policyNotFound = () =>
  new DomainError('HR_ATTENDANCE_BONUS_POLICY_NOT_FOUND', 404, 'Không tìm thấy chính sách thưởng chuyên cần này');

const policyConflict = () =>
  new DomainError(
    'HR_ATTENDANCE_BONUS_POLICY_CONFLICT',
    409,
    'Phạm vi này đã có một chính sách thưởng chuyên cần đang hiệu lực',
  );

const policyLocationInvalid = () =>
  new DomainError(
    'HR_ATTENDANCE_BONUS_POLICY_LOCATION_INVALID',
    422,
    'Chi nhánh áp dụng không tồn tại, đã lưu trữ hoặc không thuộc pháp nhân này',
  );

const policyDepartmentInvalid = () =>
  new DomainError(
    'HR_ATTENDANCE_BONUS_POLICY_DEPARTMENT_INVALID',
    422,
    'Phòng ban áp dụng không tồn tại, đã lưu trữ hoặc không thuộc pháp nhân này',
  );

async function resolveScopedEntity(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  requested: string | undefined,
): Promise<{ id: string; name: string }> {
  const { rows: scopeRows } = await sql<{ scope: string[] }>`SELECT ludy_kernel.ctx_le_scope()::text[] AS scope`.execute(
    ctx.trx,
  );
  const scope = scopeRows[0]?.scope ?? ['*'];
  const isWildcard = scope.length === 0 || scope.includes('*');

  if (requested !== undefined) {
    if (!isWildcard && !scope.includes(requested)) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền truy cập pháp nhân này');
    }
    const row = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['id', 'name'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', requested)
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('HR_LEGAL_ENTITY_NOT_FOUND', 404, 'Không tìm thấy pháp nhân này');
    }
    return row;
  }

  let q = ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select(['id', 'name', 'is_default'])
    .where('org_id', '=', ctx.orgId)
    .orderBy('is_default', 'desc')
    .orderBy('id', 'asc');
  if (!isWildcard) {
    q = q.where('id', 'in', [...scope]);
  }
  const row = await q.executeTakeFirst();
  if (!row) {
    throw new DomainError('HR_LEGAL_ENTITY_REQUIRED', 422, 'Không tìm thấy pháp nhân hợp lệ trong phạm vi hiện tại');
  }
  return { id: row.id, name: row.name };
}

async function assertActiveScopeTargets(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  legalEntityId: string,
  workLocationId: string | null,
  departmentId: string | null,
): Promise<void> {
  if (workLocationId !== null) {
    const loc = await ctx.trx
      .selectFrom('ludy_hr.work_location')
      .select(['id', 'legal_entity_id', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', workLocationId)
      .executeTakeFirst();
    if (!loc || loc.legal_entity_id !== legalEntityId || loc.archived_at !== null) {
      throw policyLocationInvalid();
    }
  }
  if (departmentId !== null) {
    const dept = await ctx.trx
      .selectFrom('ludy_hr.department')
      .select(['id', 'legal_entity_id', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', departmentId)
      .executeTakeFirst();
    if (!dept || dept.legal_entity_id !== legalEntityId || dept.archived_at !== null) {
      throw policyDepartmentInvalid();
    }
  }
}

export const attendanceBonusPolicyList = defineQuery({
  name: 'hr.payroll.attendance_bonus_policy.list',
  input: zHrAttendanceBonusPolicyList,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrAttendanceBonusPolicyView[]> => {
    userOf(ctx.actor);
    if (input.legalEntityId !== undefined) {
      await resolveScopedEntity(ctx, input.legalEntityId);
    }

    let q = ctx.trx
      .selectFrom('ludy_hr.attendance_bonus_policy as p')
      .leftJoin('ludy_hr.work_location as wl', (j) =>
        j.onRef('wl.org_id', '=', 'p.org_id').onRef('wl.id', '=', 'p.work_location_id'),
      )
      .leftJoin('ludy_hr.department as d', (j) =>
        j.onRef('d.org_id', '=', 'p.org_id').onRef('d.id', '=', 'p.department_id'),
      )
      .select([
        'p.id',
        'p.legal_entity_id',
        'p.name',
        'p.bonus_amount',
        'p.max_late_count',
        'p.max_early_leave_count',
        'p.max_unpaid_leave_days',
        'p.min_worked_days',
        'p.allow_missing_checkout',
        'p.work_location_id',
        'wl.name as work_location_name',
        'p.department_id',
        'd.name as department_name',
        'p.active',
        'p.effective_from',
        'p.effective_to',
        'p.created_at',
        'p.updated_at',
      ])
      .where('p.org_id', '=', ctx.orgId);

    if (input.legalEntityId !== undefined) q = q.where('p.legal_entity_id', '=', input.legalEntityId);
    if (input.activeOnly) q = q.where('p.active', '=', true);
    if (input.workLocationId !== undefined) {
      q =
        input.workLocationId === null
          ? q.where('p.work_location_id', 'is', null)
          : q.where('p.work_location_id', '=', input.workLocationId);
    }
    if (input.departmentId !== undefined) {
      q =
        input.departmentId === null
          ? q.where('p.department_id', 'is', null)
          : q.where('p.department_id', '=', input.departmentId);
    }

    const rows = await q.orderBy('p.active', 'desc').orderBy('p.created_at', 'desc').limit(input.limit).execute();

    return rows.map((row) => ({
      id: row.id,
      legalEntityId: row.legal_entity_id,
      name: row.name,
      bonusAmount: normalizeStage8cInputMoney(row.bonus_amount),
      maxLateCount: row.max_late_count,
      maxEarlyLeaveCount: row.max_early_leave_count,
      maxUnpaidLeaveDays: normalizeStage8cInputMoney(row.max_unpaid_leave_days),
      minWorkedDays: row.min_worked_days === null ? null : normalizeStage8cInputMoney(row.min_worked_days),
      allowMissingCheckout: row.allow_missing_checkout,
      workLocationId: row.work_location_id,
      workLocationName: row.work_location_name ?? null,
      departmentId: row.department_id,
      departmentName: row.department_name ?? null,
      active: row.active,
      effectiveFrom: row.effective_from === null ? null : iso(row.effective_from),
      effectiveTo: row.effective_to === null ? null : iso(row.effective_to),
      createdAt: isoTimestamp(row.created_at) ?? new Date().toISOString(),
      updatedAt: isoTimestamp(row.updated_at) ?? new Date().toISOString(),
    }));
  },
});

export const attendanceBonusPolicyCreate = defineCommand({
  name: 'hr.payroll.attendance_bonus_policy.create',
  input: zHrAttendanceBonusPolicyCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'attendance_bonus_policy', [
      'id',
      'legal_entity_id',
      'name',
      'bonus_amount',
      'max_late_count',
      'max_early_leave_count',
      'max_unpaid_leave_days',
      'min_worked_days',
      'allow_missing_checkout',
      'work_location_id',
      'department_id',
      'active',
      'effective_from',
      'effective_to',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrAttendanceBonusPolicyActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const entity = await resolveScopedEntity(ctx, input.legalEntityId);
    const workLocationId = input.workLocationId ?? null;
    const departmentId = input.departmentId ?? null;
    await assertActiveScopeTargets(ctx, entity.id, workLocationId, departmentId);

    const bonusAmount = money(input.bonusAmount).toDecimalPlaces(2);
    if (!bonusAmount.greaterThan(0)) {
      throw new DomainError('HR_ATTENDANCE_BONUS_POLICY_AMOUNT_INVALID', 422, 'Mức thưởng chuyên cần phải lớn hơn 0');
    }

    let inserted: { id: string; active: boolean };
    try {
      inserted = await ctx.trx
        .insertInto('ludy_hr.attendance_bonus_policy')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: entity.id,
          name: input.name.replace(/\u2014/g, '-'),
          bonus_amount: bonusAmount.toFixed(),
          max_late_count: input.maxLateCount,
          max_early_leave_count: input.maxEarlyLeaveCount,
          max_unpaid_leave_days: input.maxUnpaidLeaveDays,
          min_worked_days: input.minWorkedDays ?? null,
          allow_missing_checkout: input.allowMissingCheckout,
          work_location_id: workLocationId,
          department_id: departmentId,
          active: true,
          effective_from: input.effectiveFrom ?? null,
          effective_to: input.effectiveTo ?? null,
          created_by: callerUserId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(['id', 'active'])
        .executeTakeFirstOrThrow();
    } catch (error) {
      const pg = error as { code?: string; message?: string };
      if (pg.code === '23505') throw policyConflict();
      if (pg.code === '23514' && pg.message?.includes('HR_ATTENDANCE_BONUS_POLICY_LOCATION_INVALID')) {
        throw policyLocationInvalid();
      }
      if (pg.code === '23514' && pg.message?.includes('HR_ATTENDANCE_BONUS_POLICY_DEPARTMENT_INVALID')) {
        throw policyDepartmentInvalid();
      }
      throw error;
    }

    ctx.audit({
      policyId: inserted.id,
      legalEntityId: entity.id,
      workLocationId,
      departmentId,
      active: inserted.active,
    });
    return { policyId: inserted.id, active: inserted.active };
  },
});

export const attendanceBonusPolicyUpdate = defineCommand({
  name: 'hr.payroll.attendance_bonus_policy.update',
  input: zHrAttendanceBonusPolicyUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { policyId: string }) => ({ type: 'hr.attendance_bonus_policy', id: input.policyId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'attendance_bonus_policy', [
      'name',
      'bonus_amount',
      'max_late_count',
      'max_early_leave_count',
      'max_unpaid_leave_days',
      'min_worked_days',
      'allow_missing_checkout',
      'work_location_id',
      'department_id',
      'active',
      'effective_from',
      'effective_to',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrAttendanceBonusPolicyActionResult> => {
    userOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_hr.attendance_bonus_policy')
      .select([
        'id',
        'legal_entity_id',
        'name',
        'bonus_amount',
        'max_late_count',
        'max_early_leave_count',
        'max_unpaid_leave_days',
        'min_worked_days',
        'allow_missing_checkout',
        'work_location_id',
        'department_id',
        'active',
        'effective_from',
        'effective_to',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.policyId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw policyNotFound();

    await resolveScopedEntity(ctx, existing.legal_entity_id);

    const nextEffectiveFrom =
      input.effectiveFrom === undefined
        ? existing.effective_from === null
          ? null
          : iso(existing.effective_from)
        : input.effectiveFrom;
    const nextEffectiveTo =
      input.effectiveTo === undefined
        ? existing.effective_to === null
          ? null
          : iso(existing.effective_to)
        : input.effectiveTo;
    if (nextEffectiveFrom !== null && nextEffectiveTo !== null && nextEffectiveTo < nextEffectiveFrom) {
      throw new DomainError(
        'HR_ATTENDANCE_BONUS_POLICY_DATES_INVALID',
        422,
        'Ngày kết thúc hiệu lực phải bằng hoặc sau ngày bắt đầu hiệu lực',
      );
    }

    const nextWorkLocationId = input.workLocationId === undefined ? existing.work_location_id : input.workLocationId;
    const nextDepartmentId = input.departmentId === undefined ? existing.department_id : input.departmentId;
    const nextActive = input.active ?? existing.active;
    const reactivating = nextActive && !existing.active;
    if (
      reactivating ||
      nextWorkLocationId !== existing.work_location_id ||
      nextDepartmentId !== existing.department_id
    ) {
      await assertActiveScopeTargets(
        ctx,
        existing.legal_entity_id,
        reactivating || nextWorkLocationId !== existing.work_location_id ? nextWorkLocationId : null,
        reactivating || nextDepartmentId !== existing.department_id ? nextDepartmentId : null,
      );
    }

    const nextBonusAmount =
      input.bonusAmount !== undefined ? money(input.bonusAmount).toDecimalPlaces(2).toFixed() : existing.bonus_amount;
    if (!money(nextBonusAmount).greaterThan(0)) {
      throw new DomainError('HR_ATTENDANCE_BONUS_POLICY_AMOUNT_INVALID', 422, 'Mức thưởng chuyên cần phải lớn hơn 0');
    }

    try {
      await ctx.trx
        .updateTable('ludy_hr.attendance_bonus_policy')
        .set({
          name: input.name !== undefined ? input.name.replace(/\u2014/g, '-') : existing.name,
          bonus_amount: nextBonusAmount,
          max_late_count: input.maxLateCount ?? existing.max_late_count,
          max_early_leave_count: input.maxEarlyLeaveCount ?? existing.max_early_leave_count,
          max_unpaid_leave_days: input.maxUnpaidLeaveDays ?? existing.max_unpaid_leave_days,
          min_worked_days: input.minWorkedDays === undefined ? existing.min_worked_days : input.minWorkedDays,
          allow_missing_checkout: input.allowMissingCheckout ?? existing.allow_missing_checkout,
          work_location_id: nextWorkLocationId,
          department_id: nextDepartmentId,
          active: nextActive,
          effective_from: nextEffectiveFrom,
          effective_to: nextEffectiveTo,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    } catch (error) {
      const pg = error as { code?: string; message?: string };
      if (pg.code === '23505') throw policyConflict();
      if (pg.code === '23514' && pg.message?.includes('HR_ATTENDANCE_BONUS_POLICY_LOCATION_INVALID')) {
        throw policyLocationInvalid();
      }
      if (pg.code === '23514' && pg.message?.includes('HR_ATTENDANCE_BONUS_POLICY_DEPARTMENT_INVALID')) {
        throw policyDepartmentInvalid();
      }
      throw error;
    }

    ctx.audit({
      policyId: existing.id,
      legalEntityId: existing.legal_entity_id,
      workLocationId: nextWorkLocationId,
      departmentId: nextDepartmentId,
      active: nextActive,
    });
    return { policyId: existing.id, active: nextActive };
  },
});

export const attendanceBonusPolicyArchive = defineCommand({
  name: 'hr.payroll.attendance_bonus_policy.archive',
  input: zHrAttendanceBonusPolicyRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { policyId: string }) => ({ type: 'hr.attendance_bonus_policy', id: input.policyId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'attendance_bonus_policy', ['active', 'updated_at'])],
  handler: async (ctx, input): Promise<HrAttendanceBonusPolicyActionResult> => {
    userOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_hr.attendance_bonus_policy')
      .select(['id', 'legal_entity_id', 'active'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.policyId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw policyNotFound();

    await resolveScopedEntity(ctx, existing.legal_entity_id);

    if (existing.active) {
      await ctx.trx
        .updateTable('ludy_hr.attendance_bonus_policy')
        .set({ active: false, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    }

    ctx.audit({
      policyId: existing.id,
      legalEntityId: existing.legal_entity_id,
      active: false,
    });
    return { policyId: existing.id, active: false };
  },
});

export const hrAttendancePayPolicyCommands = [
  attendanceBonusPolicyCreate,
  attendanceBonusPolicyUpdate,
  attendanceBonusPolicyArchive,
];

export const hrAttendancePayPolicyQueries = [attendanceBonusPolicyList];
