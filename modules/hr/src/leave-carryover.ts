// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 11B (#6514, S11-2): Annual leave year-end carry-over, Q1 expiry, and unused-leave VND payout settlement.
// Owners and admins only, in commands/queries and database RLS (owner_admin + le_scope).
// All VND payout arithmetic uses decimal.js via @ludy/l10n-vn money()/toMoney().
// Audit facts carry IDs, years, months, counts, and status only, never raw day counts or money amounts.
import { sql } from 'kysely';
import {
  HR_CARRYOVER_DEFAULT_ANNUAL_DAYS,
  HR_ERASED_NAME,
  tableWrite,
  vietnamToday,
  zHrLeaveCarryoverCancel,
  zHrLeaveCarryoverCommit,
  zHrLeaveCarryoverExpire,
  zHrLeaveCarryoverList,
  zHrLeaveCarryoverPreview,
  zHrLeaveCarryoverSettle,
  zHrLeaveCarryoverSettleOffboarding,
  type HrLeaveCarryoverCancelResult,
  type HrLeaveCarryoverCommitResult,
  type HrLeaveCarryoverExpireResult,
  type HrLeaveCarryoverListResult,
  type HrLeaveCarryoverPreviewResult,
  type HrLeaveCarryoverSettleResult,
  type HrLeaveCarryoverView,
} from '@ludy/kernel-contract';
import {
  computeCarryoverQ1Expiry,
  computeYearEndLeaveCarryover,
  money,
  resolveCarryoverExpiryDate,
  toMoney,
  type LeaveEntry,
} from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { MANAGERS, lockEmployeeErasure, userOf } from './employees.ts';
import { computeAnnualLeaveBalance } from './leave.ts';
import { hrManifest } from './manifest.ts';
import { isoDate, termsInForceForMonth } from './payroll-dates.ts';
import { lockOvertimeRun } from './payroll-run.ts';
import { assertDraftOrNoPayrollRun, isoTimestamp, normalizeStage6bMoney } from './stage6b-shared.ts';

const carryoverNotFound = () =>
  new DomainError('HR_LEAVE_CARRYOVER_NOT_FOUND', 404, 'Không tìm thấy bản ghi chuyển phép năm này');

const legalEntityScopeSql = (column: 'lce.legal_entity_id' | 'e.legal_entity_id') =>
  sql<boolean>`('*' = ANY(COALESCE(ludy_kernel.ctx_le_scope(), ARRAY[]::text[])) OR ${sql.raw(column)}::text = ANY(COALESCE(ludy_kernel.ctx_le_scope(), ARRAY[]::text[])))`;

function formatDaysText(value: ReturnType<typeof money>): string {
  const rounded = value.toDecimalPlaces(2);
  return rounded.isZero() ? '0' : rounded.toFixed();
}

function addDaysIso(baseIso: string, deltaDays: number): string {
  const [y, m, d] = baseIso.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + deltaDays));
  return dt.toISOString().slice(0, 10);
}

/**
 * Loads approved annual leave days taken in Q1 / pre-expiry months (`${toYear}-01`..`expiryMonth`)
 * for committed carry-over entries so live UI, expiry batch, and `hr.today` agree on remaining days.
 */
export async function loadTakenDaysBeforeExpiryByEntry(
  trx: QueryContext['trx'],
  orgId: string,
  rows: ReadonlyArray<{ id: string; employee_id: string; to_year: number; expires_on: Date | string }>,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (rows.length === 0) return out;

  const employeeIds = [...new Set(rows.map((r) => r.employee_id))];
  const years = [...new Set(rows.map((r) => r.to_year))];
  const minMonth = `${Math.min(...years)}-01`;
  const maxMonth = `${Math.max(...years)}-12`;

  const leaveRows = await trx
    .selectFrom('ludy_hr.payroll_leave_entry')
    .select(['employee_id', 'month', 'days'])
    .where('org_id', '=', orgId)
    .where('employee_id', 'in', employeeIds)
    .where('kind', '=', 'annual_leave')
    .where('approved', '=', true)
    .where('month', '>=', minMonth)
    .where('month', '<=', maxMonth)
    .execute();

  for (const row of rows) {
    const startMonth = `${row.to_year}-01`;
    const endMonth = isoDate(row.expires_on).slice(0, 7);
    let total = money('0');
    for (const lr of leaveRows) {
      if (lr.employee_id !== row.employee_id) continue;
      if (lr.month >= startMonth && lr.month <= endMonth) {
        total = total.plus(money(lr.days));
      }
    }
    out.set(row.id, formatDaysText(total));
  }
  return out;
}

async function trimOpeningBalanceForCarryover(
  ctx: CommandContext,
  employeeId: string,
  toYear: number,
  daysToRemove: ReturnType<typeof money>,
): Promise<void> {
  if (!daysToRemove.gt(0)) return;
  const month = `${toYear}-01`;
  const existing = await ctx.trx
    .selectFrom('ludy_hr.payroll_leave_entry')
    .select(['id', 'days'])
    .where('org_id', '=', ctx.orgId)
    .where('employee_id', '=', employeeId)
    .where('month', '=', month)
    .where('kind', '=', 'opening_balance')
    .executeTakeFirst();
  if (!existing) return;

  const remaining = money(existing.days).minus(daysToRemove);
  if (remaining.lte(0)) {
    await ctx.trx
      .deleteFrom('ludy_hr.payroll_leave_entry')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();
  } else {
    await ctx.trx
      .updateTable('ludy_hr.payroll_leave_entry')
      .set({
        days: remaining.toDecimalPlaces(2).toFixed(),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();
  }
}

async function loadCarryoverViews(
  ctx: QueryContext,
  opts: {
    fromYear?: number | undefined;
    toYear?: number | undefined;
    legalEntityId?: string | undefined;
    employeeId?: string | undefined;
    status?: HrLeaveCarryoverView['status'] | undefined;
    entryIds?: readonly string[] | undefined;
    limit?: number | undefined;
  },
): Promise<HrLeaveCarryoverView[]> {
  let q = ctx.trx
    .selectFrom('ludy_hr.leave_carryover_entry as lce')
    .innerJoin('ludy_hr.payroll_employee as e', (j) =>
      j.onRef('e.org_id', '=', 'lce.org_id').onRef('e.id', '=', 'lce.employee_id'),
    )
    .leftJoin('ludy_hr.department as d', (j) =>
      j.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
    )
    .select([
      'lce.id',
      'lce.legal_entity_id',
      'lce.employee_id',
      'e.display_name as employee_name',
      'e.erased_at as employee_erased_at',
      'd.name as department_name',
      'lce.from_year',
      'lce.to_year',
      'lce.unused_days',
      'lce.carried_days',
      'lce.used_carried_days',
      'lce.expires_on',
      'lce.payout_days',
      'lce.payout_amount',
      'lce.max_carryover_days',
      'lce.annual_days_default',
      'lce.status',
      'lce.payroll_adjustment_id',
      'lce.adjustment_month',
      'lce.committed_by',
      'lce.committed_at',
      'lce.created_at',
      'lce.updated_at',
    ])
    .where('lce.org_id', '=', ctx.orgId)
    .where(legalEntityScopeSql('lce.legal_entity_id'));

  if (opts.fromYear !== undefined) q = q.where('lce.from_year', '=', opts.fromYear);
  if (opts.toYear !== undefined) q = q.where('lce.to_year', '=', opts.toYear);
  if (opts.legalEntityId !== undefined) q = q.where('lce.legal_entity_id', '=', opts.legalEntityId);
  if (opts.employeeId !== undefined) q = q.where('lce.employee_id', '=', opts.employeeId);
  if (opts.status !== undefined) q = q.where('lce.status', '=', opts.status);
  if (opts.entryIds !== undefined && opts.entryIds.length > 0) q = q.where('lce.id', 'in', [...opts.entryIds]);

  const rows = await q
    .orderBy('lce.from_year', 'desc')
    .orderBy('lce.to_year', 'desc')
    .orderBy('lce.created_at', 'desc')
    .orderBy('lce.id', 'asc')
    .limit(opts.limit ?? 200)
    .execute();

  const committedRows = rows.filter((r) => r.status === 'committed' && money(r.carried_days).gt(0));
  const takenBeforeExpiry = await loadTakenDaysBeforeExpiryByEntry(ctx.trx, ctx.orgId, committedRows);

  return rows.map((r) => {
    const carried = money(r.carried_days);
    let usedCarried = money(r.used_carried_days);
    if (r.status === 'committed' && carried.gt(0)) {
      const takenQ1 = takenBeforeExpiry.get(r.id) ?? '0';
      usedCarried = money(computeCarryoverQ1Expiry({ carriedDays: r.carried_days, takenAnnualDaysBeforeExpiry: takenQ1 }).usedCarriedDays);
    }
    const isTerminal = r.status === 'expired' || r.status === 'settled' || r.status === 'cancelled';
    const remaining = isTerminal ? money('0') : carried.minus(usedCarried);
    const remainingPositive = remaining.gt(0) ? remaining : money('0');
    return {
      id: r.id,
      legalEntityId: r.legal_entity_id,
      employeeId: r.employee_id,
      employeeName: r.employee_erased_at !== null ? HR_ERASED_NAME : (r.employee_name ?? HR_ERASED_NAME),
      departmentName: r.department_name ?? null,
      fromYear: r.from_year,
      toYear: r.to_year,
      unusedDays: formatDaysText(money(r.unused_days)),
      carriedDays: formatDaysText(carried),
      usedCarriedDays: formatDaysText(usedCarried),
      remainingCarriedDays: formatDaysText(remainingPositive),
      expiresOn: isoDate(r.expires_on),
      payoutDays: formatDaysText(money(r.payout_days)),
      payoutAmount: toMoney(money(r.payout_amount)),
      maxCarryoverDays: formatDaysText(money(r.max_carryover_days)),
      annualDaysDefault: formatDaysText(money(r.annual_days_default)),
      status: r.status,
      payrollAdjustmentId: r.payroll_adjustment_id,
      adjustmentMonth: r.adjustment_month,
      committedBy: r.committed_by,
      committedAt: isoTimestamp(r.committed_at),
      createdAt: isoTimestamp(r.created_at) ?? new Date().toISOString(),
      updatedAt: isoTimestamp(r.updated_at) ?? new Date().toISOString(),
    };
  });
}

export const leaveCarryoverList = defineQuery({
  name: 'hr.payroll.leave.carryover.list',
  input: zHrLeaveCarryoverList,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrLeaveCarryoverListResult> => {
    userOf(ctx.actor);
    const items = await loadCarryoverViews(ctx, {
      fromYear: input.fromYear,
      toYear: input.toYear,
      legalEntityId: input.legalEntityId,
      employeeId: input.employeeId,
      status: input.status,
      limit: input.limit,
    });

    const todayVn = vietnamToday(new Date());
    const horizon = addDaysIso(todayVn, 30);

    let previewCount = 0;
    let committedCount = 0;
    let expiredCount = 0;
    let settledCount = 0;
    let expiringSoonCount = 0;
    let totalUnused = money('0');
    let totalCarried = money('0');
    let totalUsedCarried = money('0');
    let totalRemainingCarried = money('0');
    let totalPayoutDays = money('0');
    let totalPayoutAmount = money('0');

    for (const item of items) {
      if (item.status === 'cancelled') continue;
      if (item.status === 'preview') previewCount += 1;
      if (item.status === 'committed') committedCount += 1;
      if (item.status === 'expired') expiredCount += 1;
      if (item.status === 'settled') settledCount += 1;
      if (
        item.status === 'committed' &&
        money(item.remainingCarriedDays).gt(0) &&
        item.expiresOn >= todayVn &&
        item.expiresOn <= horizon
      ) {
        expiringSoonCount += 1;
      }
      totalUnused = totalUnused.plus(money(item.unusedDays));
      totalCarried = totalCarried.plus(money(item.carriedDays));
      totalUsedCarried = totalUsedCarried.plus(money(item.usedCarriedDays));
      totalRemainingCarried = totalRemainingCarried.plus(money(item.remainingCarriedDays));
      totalPayoutDays = totalPayoutDays.plus(money(item.payoutDays));
      totalPayoutAmount = totalPayoutAmount.plus(money(item.payoutAmount));
    }

    return {
      items,
      summary: {
        totalEntries: items.filter((i) => i.status !== 'cancelled').length,
        previewCount,
        committedCount,
        expiredCount,
        settledCount,
        expiringSoonCount,
        totalUnusedDays: formatDaysText(totalUnused),
        totalCarriedDays: formatDaysText(totalCarried),
        totalUsedCarriedDays: formatDaysText(totalUsedCarried),
        totalRemainingCarriedDays: formatDaysText(totalRemainingCarried),
        totalPayoutDays: formatDaysText(totalPayoutDays),
        totalPayoutAmount: toMoney(totalPayoutAmount),
      },
    };
  },
});

export const leaveCarryoverPreview = defineCommand({
  name: 'hr.payroll.leave.carryover.preview',
  input: zHrLeaveCarryoverPreview,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'leave_carryover_entry', [
      'legal_entity_id',
      'employee_id',
      'from_year',
      'to_year',
      'unused_days',
      'carried_days',
      'used_carried_days',
      'expires_on',
      'payout_days',
      'payout_amount',
      'max_carryover_days',
      'annual_days_default',
      'status',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrLeaveCarryoverPreviewResult> => {
    const userId = userOf(ctx.actor);
    const expiresOn = resolveCarryoverExpiryDate(input.toYear, input.expiryMonthDay);
    if (!expiresOn) {
      throw new DomainError(
        'HR_CARRYOVER_INVALID_EXPIRY_DATE',
        422,
        `Ngày hết hạn ${input.expiryMonthDay} không hợp lệ cho năm ${input.toYear}`,
      );
    }

    let empQ = ctx.trx
      .selectFrom('ludy_hr.payroll_employee as e')
      .select(['e.id'])
      .where('e.org_id', '=', ctx.orgId)
      .where('e.erased_at', 'is', null)
      .where('e.status', '=', 'active')
      .where(legalEntityScopeSql('e.legal_entity_id'));

    if (input.legalEntityId !== undefined) empQ = empQ.where('e.legal_entity_id', '=', input.legalEntityId);
    if (input.employeeIds !== undefined && input.employeeIds.length > 0) {
      empQ = empQ.where('e.id', 'in', [...input.employeeIds]);
    }

    const candidateIds = (await empQ.orderBy('e.id', 'asc').execute())
      .map((e) => e.id)
      .sort((a, b) => a.localeCompare(b));

    for (const empId of candidateIds) {
      await lockEmployeeErasure(ctx.trx, ctx.orgId, empId);
    }

    const employees =
      candidateIds.length > 0
        ? (
            await ctx.trx
              .selectFrom('ludy_hr.payroll_employee as e')
              .select(['e.id', 'e.legal_entity_id', 'e.status', 'e.ended_on', 'e.erased_at'])
              .where('e.org_id', '=', ctx.orgId)
              .where('e.id', 'in', candidateIds)
              .where('e.erased_at', 'is', null)
              .where('e.status', '=', 'active')
              .where(legalEntityScopeSql('e.legal_entity_id'))
              .execute()
          ).sort((a, b) => a.id.localeCompare(b.id))
        : [];

    const empIds = employees.map((e) => e.id);
    const existingRows =
      empIds.length > 0
        ? await ctx.trx
            .selectFrom('ludy_hr.leave_carryover_entry')
            .select(['id', 'employee_id', 'status'])
            .where('org_id', '=', ctx.orgId)
            .where('from_year', '=', input.fromYear)
            .where('to_year', '=', input.toYear)
            .where('employee_id', 'in', empIds)
            .where('status', '!=', 'cancelled')
            .execute()
        : [];
    const existingByEmp = new Map(existingRows.map((r) => [r.employee_id, r]));

    const touchedEntryIds: string[] = [];
    let createdOrUpdatedCount = 0;
    let skippedExistingCount = 0;

    for (const emp of employees) {
      const existing = existingByEmp.get(emp.id);
      if (existing && existing.status !== 'preview') {
        skippedExistingCount += 1;
        touchedEntryIds.push(existing.id);
        continue;
      }

      const termsAsc = await ctx.trx
        .selectFrom('ludy_hr.payroll_employment')
        .select(['effective_from', 'base_wage', 'pay_basis', 'hourly_rate', 'scheduled_hours_per_day'])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', emp.id)
        .orderBy('effective_from', 'asc')
        .execute();

      const firstTerm = termsAsc[0];
      if (!firstTerm) {
        skippedExistingCount += 1;
        continue;
      }
      const hireDate = isoDate(firstTerm.effective_from);
      if (hireDate > `${input.fromYear}-12-31`) {
        skippedExistingCount += 1;
        continue;
      }

      const leaveRows = await ctx.trx
        .selectFrom('ludy_hr.payroll_leave_entry')
        .select(['month', 'kind', 'days', 'approved'])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', emp.id)
        .where('month', '>=', `${input.fromYear}-01`)
        .where('month', '<=', `${input.fromYear}-12`)
        .execute();

      const leaveEntries: LeaveEntry[] = leaveRows
        .filter((r) => r.approved || r.kind === 'unpaid_leave')
        .map((r) => ({
          month: r.month,
          kind: r.kind,
          days: r.days,
          approved: r.approved,
        }));

      const balance = computeAnnualLeaveBalance({
        year: String(input.fromYear),
        standardAnnualDays: input.annualDaysDefault,
        hireDate,
        endedOn: emp.ended_on ? isoDate(emp.ended_on) : null,
        entries: leaveEntries,
        ...(input.workweek !== undefined ? { workweek: input.workweek } : {}),
      });

      const refTerm = termsInForceForMonth(termsAsc, `${input.fromYear}-12`) ?? termsAsc[termsAsc.length - 1]!;
      const calc = computeYearEndLeaveCarryover({
        remainingAnnualDays: balance.remainingAnnualDays,
        maxCarryoverDays: input.maxCarryoverDays,
        payoutMode: input.payoutMode,
        dailyWageInput: {
          baseWage: refTerm.base_wage,
          payBasis: refTerm.pay_basis,
          hourlyRate: refTerm.hourly_rate,
          scheduledHoursPerDay: refTerm.scheduled_hours_per_day,
        },
      });

      if (existing && existing.status === 'preview') {
        await ctx.trx
          .updateTable('ludy_hr.leave_carryover_entry')
          .set({
            unused_days: money(calc.unusedDays).toDecimalPlaces(2).toFixed(),
            carried_days: money(calc.carriedDays).toDecimalPlaces(2).toFixed(),
            used_carried_days: '0.00',
            expires_on: expiresOn,
            payout_days: money(calc.payoutDays).toDecimalPlaces(2).toFixed(),
            payout_amount: normalizeStage6bMoney(calc.payoutAmount),
            max_carryover_days: money(input.maxCarryoverDays).toDecimalPlaces(2).toFixed(),
            annual_days_default: money(input.annualDaysDefault).toDecimalPlaces(2).toFixed(),
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.id)
          .execute();
        touchedEntryIds.push(existing.id);
      } else {
        const inserted = await ctx.trx
          .insertInto('ludy_hr.leave_carryover_entry')
          .values({
            org_id: ctx.orgId,
            legal_entity_id: emp.legal_entity_id,
            employee_id: emp.id,
            from_year: input.fromYear,
            to_year: input.toYear,
            unused_days: money(calc.unusedDays).toDecimalPlaces(2).toFixed(),
            carried_days: money(calc.carriedDays).toDecimalPlaces(2).toFixed(),
            used_carried_days: '0.00',
            expires_on: expiresOn,
            payout_days: money(calc.payoutDays).toDecimalPlaces(2).toFixed(),
            payout_amount: normalizeStage6bMoney(calc.payoutAmount),
            max_carryover_days: money(input.maxCarryoverDays).toDecimalPlaces(2).toFixed(),
            annual_days_default: money(input.annualDaysDefault).toDecimalPlaces(2).toFixed(),
            status: 'preview',
            created_by: userId,
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        touchedEntryIds.push(inserted.id);
      }
      createdOrUpdatedCount += 1;
    }

    const entries =
      touchedEntryIds.length > 0
        ? await loadCarryoverViews(ctx, { entryIds: touchedEntryIds, limit: Math.max(200, touchedEntryIds.length) })
        : [];

    let totalUnused = money('0');
    let totalCarried = money('0');
    let totalPayoutDays = money('0');
    let totalPayoutAmount = money('0');
    for (const entry of entries) {
      totalUnused = totalUnused.plus(money(entry.unusedDays));
      totalCarried = totalCarried.plus(money(entry.carriedDays));
      totalPayoutDays = totalPayoutDays.plus(money(entry.payoutDays));
      totalPayoutAmount = totalPayoutAmount.plus(money(entry.payoutAmount));
    }

    ctx.audit({
      fromYear: input.fromYear,
      toYear: input.toYear,
      legalEntityId: input.legalEntityId ?? null,
      payoutMode: input.payoutMode,
      count: createdOrUpdatedCount,
      skippedCount: skippedExistingCount,
    });

    return {
      fromYear: input.fromYear,
      toYear: input.toYear,
      expiresOn,
      maxCarryoverDays: formatDaysText(money(input.maxCarryoverDays)),
      annualDaysDefault: formatDaysText(money(input.annualDaysDefault)),
      payoutMode: input.payoutMode,
      createdOrUpdatedCount,
      skippedExistingCount,
      totalUnusedDays: formatDaysText(totalUnused),
      totalCarriedDays: formatDaysText(totalCarried),
      totalPayoutDays: formatDaysText(totalPayoutDays),
      totalPayoutAmount: toMoney(totalPayoutAmount),
      entries,
    };
  },
});

export const leaveCarryoverCommit = defineCommand({
  name: 'hr.payroll.leave.carryover.commit',
  input: zHrLeaveCarryoverCommit,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'leave_carryover_entry', [
      'status',
      'committed_by',
      'committed_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_leave_entry', [
      'legal_entity_id',
      'employee_id',
      'month',
      'kind',
      'days',
      'approved',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrLeaveCarryoverCommitResult> => {
    const userId = userOf(ctx.actor);

    let q = ctx.trx
      .selectFrom('ludy_hr.leave_carryover_entry as lce')
      .select(['lce.id', 'lce.legal_entity_id', 'lce.employee_id', 'lce.carried_days'])
      .where('lce.org_id', '=', ctx.orgId)
      .where('lce.from_year', '=', input.fromYear)
      .where('lce.to_year', '=', input.toYear)
      .where('lce.status', '=', 'preview')
      .where(legalEntityScopeSql('lce.legal_entity_id'));

    if (input.legalEntityId !== undefined) q = q.where('lce.legal_entity_id', '=', input.legalEntityId);
    if (input.entryIds !== undefined && input.entryIds.length > 0) {
      q = q.where('lce.id', 'in', [...input.entryIds]);
    }

    const targets = (await q.orderBy('lce.employee_id', 'asc').execute()).sort((a, b) =>
      a.employee_id.localeCompare(b.employee_id),
    );
    if (targets.length === 0) {
      throw new DomainError(
        'HR_CARRYOVER_NOTHING_TO_COMMIT',
        409,
        'Không có bản ghi chuyển phép nào ở trạng thái xem trước để chốt',
      );
    }

    const targetEmpIds = [...new Set(targets.map((t) => t.employee_id))].sort((a, b) => a.localeCompare(b));
    for (const empId of targetEmpIds) {
      await lockEmployeeErasure(ctx.trx, ctx.orgId, empId);
    }

    const empRowsAfterLock = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', targetEmpIds)
      .execute();
    const empById = new Map(empRowsAfterLock.map((r) => [r.id, r]));
    for (const empId of targetEmpIds) {
      const emp = empById.get(empId);
      if (!emp || emp.erased_at !== null) {
        throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã được xóa theo yêu cầu');
      }
    }

    let openingBalanceUpdatedCount = 0;
    const targetMonth = `${input.toYear}-01`;

    for (const row of targets) {
      await ctx.trx
        .updateTable('ludy_hr.leave_carryover_entry')
        .set({
          status: 'committed',
          committed_by: userId,
          committed_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .where('status', '=', 'preview')
        .execute();

      const carried = money(row.carried_days);
      if (carried.gt(0)) {
        const existingOpening = await ctx.trx
          .selectFrom('ludy_hr.payroll_leave_entry')
          .select(['id', 'days'])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', '=', row.employee_id)
          .where('month', '=', targetMonth)
          .where('kind', '=', 'opening_balance')
          .executeTakeFirst();

        if (existingOpening) {
          const mergedDays = money(existingOpening.days).plus(carried).toDecimalPlaces(2).toFixed();
          await ctx.trx
            .updateTable('ludy_hr.payroll_leave_entry')
            .set({
              days: mergedDays,
              approved: true,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', existingOpening.id)
            .execute();
        } else {
          await ctx.trx
            .insertInto('ludy_hr.payroll_leave_entry')
            .values({
              org_id: ctx.orgId,
              legal_entity_id: row.legal_entity_id,
              employee_id: row.employee_id,
              month: targetMonth,
              kind: 'opening_balance',
              days: carried.toDecimalPlaces(2).toFixed(),
              approved: true,
              created_by: userId,
              created_at: ctx.now,
              updated_at: ctx.now,
            })
            .execute();
        }
        openingBalanceUpdatedCount += 1;
      }
    }

    const entries = await loadCarryoverViews(ctx, {
      entryIds: targets.map((t) => t.id),
      limit: Math.max(200, targets.length),
    });

    ctx.audit({
      fromYear: input.fromYear,
      toYear: input.toYear,
      legalEntityId: input.legalEntityId ?? null,
      count: targets.length,
      openingBalanceUpdatedCount,
    });

    return {
      fromYear: input.fromYear,
      toYear: input.toYear,
      committedCount: targets.length,
      openingBalanceUpdatedCount,
      entries,
    };
  },
});

export const leaveCarryoverExpire = defineCommand({
  name: 'hr.payroll.leave.carryover.expire',
  input: zHrLeaveCarryoverExpire,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'leave_carryover_entry', [
      'used_carried_days',
      'status',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_leave_entry', ['days', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<HrLeaveCarryoverExpireResult> => {
    userOf(ctx.actor);
    const asOfDate = input.asOfDate ?? vietnamToday(new Date());

    let q = ctx.trx
      .selectFrom('ludy_hr.leave_carryover_entry as lce')
      .innerJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'lce.org_id').onRef('e.id', '=', 'lce.employee_id'),
      )
      .select([
        'lce.id',
        'lce.employee_id',
        'lce.to_year',
        'lce.carried_days',
        'lce.expires_on',
      ])
      .where('lce.org_id', '=', ctx.orgId)
      .where('lce.status', '=', 'committed')
      .where('lce.expires_on', '<=', asOfDate)
      .where('e.erased_at', 'is', null)
      .where(legalEntityScopeSql('lce.legal_entity_id'));

    if (input.toYear !== undefined) q = q.where('lce.to_year', '=', input.toYear);
    if (input.legalEntityId !== undefined) q = q.where('lce.legal_entity_id', '=', input.legalEntityId);

    const candidateTargets = (await q.orderBy('lce.employee_id', 'asc').execute()).sort((a, b) =>
      a.employee_id.localeCompare(b.employee_id),
    );

    const candidateEmpIds = [...new Set(candidateTargets.map((t) => t.employee_id))].sort((a, b) => a.localeCompare(b));
    for (const empId of candidateEmpIds) {
      await lockEmployeeErasure(ctx.trx, ctx.orgId, empId);
    }

    const activeEmpAfterLock =
      candidateEmpIds.length > 0
        ? await ctx.trx
            .selectFrom('ludy_hr.payroll_employee')
            .select(['id'])
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', candidateEmpIds)
            .where('erased_at', 'is', null)
            .execute()
        : [];
    const activeEmpSet = new Set(activeEmpAfterLock.map((r) => r.id));
    const targets = candidateTargets.filter((row) => activeEmpSet.has(row.employee_id));

    const takenMap = await loadTakenDaysBeforeExpiryByEntry(ctx.trx, ctx.orgId, targets);
    let totalForfeited = money('0');

    for (const row of targets) {
      const takenQ1 = takenMap.get(row.id) ?? '0';
      const calc = computeCarryoverQ1Expiry({
        carriedDays: row.carried_days,
        takenAnnualDaysBeforeExpiry: takenQ1,
      });
      await ctx.trx
        .updateTable('ludy_hr.leave_carryover_entry')
        .set({
          used_carried_days: money(calc.usedCarriedDays).toDecimalPlaces(2).toFixed(),
          status: 'expired',
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .where('status', '=', 'committed')
        .execute();

      const forfeited = money(calc.expiredDays);
      if (forfeited.gt(0)) {
        totalForfeited = totalForfeited.plus(forfeited);
        await trimOpeningBalanceForCarryover(ctx, row.employee_id, row.to_year, forfeited);
      }
    }

    const entries =
      targets.length > 0
        ? await loadCarryoverViews(ctx, { entryIds: targets.map((t) => t.id), limit: Math.max(200, targets.length) })
        : [];

    ctx.audit({
      asOfDate,
      toYear: input.toYear ?? null,
      legalEntityId: input.legalEntityId ?? null,
      count: targets.length,
    });

    return {
      asOfDate,
      expiredCount: targets.length,
      totalForfeitedDays: formatDaysText(totalForfeited),
      entries,
    };
  },
});

export const leaveCarryoverSettle = defineCommand({
  name: 'hr.payroll.leave.carryover.settle',
  input: zHrLeaveCarryoverSettle,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { entryId: string }) => ({ type: 'hr.leave_carryover_entry', id: input.entryId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'leave_carryover_entry', [
      'used_carried_days',
      'payout_days',
      'payout_amount',
      'status',
      'payroll_adjustment_id',
      'adjustment_month',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_adjustment_item', [
      'legal_entity_id',
      'employee_id',
      'month',
      'kind',
      'amount',
      'reason',
      'status',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_leave_entry', ['days', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<HrLeaveCarryoverSettleResult> => {
    const userId = userOf(ctx.actor);
    const preRead = await ctx.trx
      .selectFrom('ludy_hr.leave_carryover_entry as lce')
      .select(['lce.id', 'lce.legal_entity_id', 'lce.employee_id', 'lce.from_year', 'lce.to_year', 'lce.status'])
      .where('lce.org_id', '=', ctx.orgId)
      .where('lce.id', '=', input.entryId)
      .where(legalEntityScopeSql('lce.legal_entity_id'))
      .executeTakeFirst();
    if (!preRead) throw carryoverNotFound();

    await lockOvertimeRun(ctx.trx, ctx.orgId, preRead.legal_entity_id, input.adjustmentMonth);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);

    const row = await ctx.trx
      .selectFrom('ludy_hr.leave_carryover_entry as lce')
      .innerJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'lce.org_id').onRef('e.id', '=', 'lce.employee_id'),
      )
      .select([
        'lce.id',
        'lce.legal_entity_id',
        'lce.employee_id',
        'lce.from_year',
        'lce.to_year',
        'lce.carried_days',
        'lce.used_carried_days',
        'lce.expires_on',
        'lce.payout_days',
        'lce.payout_amount',
        'lce.status',
        'lce.payroll_adjustment_id',
        'e.erased_at',
      ])
      .where('lce.org_id', '=', ctx.orgId)
      .where('lce.id', '=', input.entryId)
      .executeTakeFirst();
    if (!row) throw carryoverNotFound();
    if (row.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã được xóa theo yêu cầu');
    }
    if (row.status !== 'committed' && row.status !== 'expired') {
      throw new DomainError(
        'HR_CARRYOVER_INVALID_STATE',
        409,
        'Chỉ thanh toán phép dư cho bản ghi chuyển phép đã chốt hoặc đã hết hạn Q1',
      );
    }
    if (row.payroll_adjustment_id !== null) {
      throw new DomainError('HR_CARRYOVER_ALREADY_SETTLED', 409, 'Khoản phép dư này đã được tạo điều chỉnh lương');
    }

    await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, row.legal_entity_id, input.adjustmentMonth);

    let payoutDaysDec = money(row.payout_days);
    let payoutAmountDec = money(row.payout_amount);
    let nextUsedCarriedDec = money(row.used_carried_days);

    if (input.settleRemainingCarried) {
      let usedBefore = nextUsedCarriedDec;
      if (row.status === 'committed') {
        const takenMap = await loadTakenDaysBeforeExpiryByEntry(ctx.trx, ctx.orgId, [row]);
        const takenQ1 = takenMap.get(row.id) ?? '0';
        usedBefore = money(
          computeCarryoverQ1Expiry({ carriedDays: row.carried_days, takenAnnualDaysBeforeExpiry: takenQ1 }).usedCarriedDays,
        );
      }
      const remainingCarried = money(row.carried_days).minus(usedBefore);
      if (remainingCarried.gt(0)) {
        const termsAsc = await ctx.trx
          .selectFrom('ludy_hr.payroll_employment')
          .select(['effective_from', 'base_wage', 'pay_basis', 'hourly_rate', 'scheduled_hours_per_day'])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', '=', row.employee_id)
          .orderBy('effective_from', 'asc')
          .execute();
        const refTerm = termsInForceForMonth(termsAsc, input.adjustmentMonth) ?? termsAsc[termsAsc.length - 1];
        if (!refTerm) {
          throw new DomainError('HR_EMPLOYEE_NOT_PAID', 409, 'Nhân viên này chưa có hợp đồng làm việc');
        }
        const extraCalc = computeYearEndLeaveCarryover({
          remainingAnnualDays: formatDaysText(remainingCarried),
          maxCarryoverDays: '0',
          payoutMode: 'all',
          dailyWageInput: {
            baseWage: refTerm.base_wage,
            payBasis: refTerm.pay_basis,
            hourlyRate: refTerm.hourly_rate,
            scheduledHoursPerDay: refTerm.scheduled_hours_per_day,
          },
        });
        payoutDaysDec = payoutDaysDec.plus(money(extraCalc.payoutDays));
        payoutAmountDec = payoutAmountDec.plus(money(extraCalc.payoutAmount));
        nextUsedCarriedDec = usedBefore;
        if (row.status === 'committed') {
          await trimOpeningBalanceForCarryover(ctx, row.employee_id, row.to_year, remainingCarried);
        }
      }
    }

    if (!payoutDaysDec.gt(0) || !payoutAmountDec.gt(0)) {
      throw new DomainError('HR_CARRYOVER_ZERO_PAYOUT', 422, 'Không có ngày phép dư hoặc số tiền cần thanh toán');
    }

    const storedPayoutDays = payoutDaysDec.toDecimalPlaces(2).toFixed();
    const storedPayoutAmount = normalizeStage6bMoney(toMoney(payoutAmountDec));
    const reasonText =
      input.reason ??
      `Thanh toán ${formatDaysText(payoutDaysDec)} ngày phép năm ${row.from_year} chưa nghỉ`;

    const adj = await ctx.trx
      .insertInto('ludy_hr.payroll_adjustment_item')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: row.legal_entity_id,
        employee_id: row.employee_id,
        month: input.adjustmentMonth,
        kind: 'retro_pay',
        amount: storedPayoutAmount,
        reason: reasonText,
        status: 'pending',
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    await ctx.trx
      .updateTable('ludy_hr.leave_carryover_entry')
      .set({
        used_carried_days: nextUsedCarriedDec.toDecimalPlaces(2).toFixed(),
        payout_days: storedPayoutDays,
        payout_amount: storedPayoutAmount,
        status: 'settled',
        payroll_adjustment_id: adj.id,
        adjustment_month: input.adjustmentMonth,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    const [view] = await loadCarryoverViews(ctx, { entryIds: [row.id], limit: 1 });
    if (!view) throw carryoverNotFound();

    ctx.audit({
      entryId: row.id,
      employeeId: row.employee_id,
      legalEntityId: row.legal_entity_id,
      payrollAdjustmentId: adj.id,
      adjustmentMonth: input.adjustmentMonth,
      status: 'settled',
    });

    return {
      entry: view,
      payrollAdjustmentId: adj.id,
      adjustmentMonth: input.adjustmentMonth,
      payoutDays: view.payoutDays,
      payoutAmount: view.payoutAmount,
    };
  },
});

export const leaveCarryoverSettleOffboarding = defineCommand({
  name: 'hr.payroll.leave.carryover.settle_offboarding',
  input: zHrLeaveCarryoverSettleOffboarding,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { employeeId: string }) => ({ type: 'hr.payroll_employee', id: input.employeeId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'leave_carryover_entry', [
      'legal_entity_id',
      'employee_id',
      'from_year',
      'to_year',
      'unused_days',
      'carried_days',
      'used_carried_days',
      'expires_on',
      'payout_days',
      'payout_amount',
      'max_carryover_days',
      'annual_days_default',
      'status',
      'payroll_adjustment_id',
      'adjustment_month',
      'created_by',
      'committed_by',
      'committed_at',
      'created_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_adjustment_item', [
      'legal_entity_id',
      'employee_id',
      'month',
      'kind',
      'amount',
      'reason',
      'status',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrLeaveCarryoverSettleResult> => {
    const userId = userOf(ctx.actor);
    const preEmp = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee as e')
      .select(['e.id', 'e.legal_entity_id', 'e.ended_on', 'e.erased_at'])
      .where('e.org_id', '=', ctx.orgId)
      .where('e.id', '=', input.employeeId)
      .where(legalEntityScopeSql('e.legal_entity_id'))
      .executeTakeFirst();
    if (!preEmp) {
      throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên này');
    }

    await lockOvertimeRun(ctx.trx, ctx.orgId, preEmp.legal_entity_id, input.adjustmentMonth);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, preEmp.id);

    const emp = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'legal_entity_id', 'ended_on', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.employeeId)
      .executeTakeFirst();
    if (!emp) {
      throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên này');
    }
    if (emp.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã được xóa theo yêu cầu');
    }

    await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, emp.legal_entity_id, input.adjustmentMonth);

    const termsAsc = await ctx.trx
      .selectFrom('ludy_hr.payroll_employment')
      .select(['effective_from', 'base_wage', 'pay_basis', 'hourly_rate', 'scheduled_hours_per_day'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .orderBy('effective_from', 'asc')
      .execute();
    const firstTerm = termsAsc[0];
    if (!firstTerm) {
      throw new DomainError('HR_EMPLOYEE_NOT_PAID', 409, 'Nhân viên này chưa có hợp đồng làm việc');
    }

    const hireDate = isoDate(firstTerm.effective_from);
    const todayVn = vietnamToday(new Date());
    const asOfDate =
      input.endedOn ?? (emp.ended_on !== null ? isoDate(emp.ended_on) : todayVn < hireDate ? hireDate : todayVn);
    if (asOfDate < hireDate) {
      throw new DomainError('HR_END_BEFORE_START', 422, 'Ngày nghỉ việc không thể trước ngày bắt đầu làm việc');
    }

    const year = Number(asOfDate.slice(0, 4));
    const existing = await ctx.trx
      .selectFrom('ludy_hr.leave_carryover_entry')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .where('from_year', '=', year)
      .where('to_year', '=', year)
      .where('status', '!=', 'cancelled')
      .executeTakeFirst();
    if (existing) {
      throw new DomainError(
        'HR_CARRYOVER_ALREADY_SETTLED',
        409,
        'Nhân viên này đã được tạo khoản thanh toán phép dư nghỉ việc trong năm này',
      );
    }

    const leaveRows = await ctx.trx
      .selectFrom('ludy_hr.payroll_leave_entry')
      .select(['month', 'kind', 'days', 'approved'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .where('month', '>=', `${year}-01`)
      .where('month', '<=', `${year}-12`)
      .execute();

    const annualDaysDefault = input.annualDaysDefault ?? HR_CARRYOVER_DEFAULT_ANNUAL_DAYS;
    const balance = computeAnnualLeaveBalance({
      year: String(year),
      standardAnnualDays: annualDaysDefault,
      hireDate,
      endedOn: asOfDate,
      asOfMonth: asOfDate.slice(0, 7),
      entries: leaveRows
        .filter((r) => r.approved || r.kind === 'unpaid_leave')
        .map((r) => ({ month: r.month, kind: r.kind, days: r.days, approved: r.approved })),
    });

    const refTerm = termsInForceForMonth(termsAsc, asOfDate.slice(0, 7)) ?? firstTerm;
    const calc = computeYearEndLeaveCarryover({
      remainingAnnualDays: balance.remainingAnnualDays,
      maxCarryoverDays: '0',
      payoutMode: 'all',
      dailyWageInput: {
        baseWage: refTerm.base_wage,
        payBasis: refTerm.pay_basis,
        hourlyRate: refTerm.hourly_rate,
        scheduledHoursPerDay: refTerm.scheduled_hours_per_day,
      },
    });

    if (!money(calc.payoutDays).gt(0) || !money(calc.payoutAmount).gt(0)) {
      throw new DomainError('HR_CARRYOVER_ZERO_PAYOUT', 422, 'Nhân viên không còn ngày phép năm dư cần thanh toán');
    }

    const storedDays = money(calc.payoutDays).toDecimalPlaces(2).toFixed();
    const storedAmount = normalizeStage6bMoney(calc.payoutAmount);
    const reasonText =
      input.reason ??
      `Thanh toán ${calc.payoutDays} ngày phép năm ${year} chưa nghỉ khi thôi việc (${asOfDate})`;

    const adj = await ctx.trx
      .insertInto('ludy_hr.payroll_adjustment_item')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: emp.legal_entity_id,
        employee_id: emp.id,
        month: input.adjustmentMonth,
        kind: 'retro_pay',
        amount: storedAmount,
        reason: reasonText,
        status: 'pending',
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    const priorCommittedCarryovers = await ctx.trx
      .selectFrom('ludy_hr.leave_carryover_entry')
      .select(['id', 'carried_days'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .where('to_year', '=', year)
      .where('status', '=', 'committed')
      .execute();

    for (const prior of priorCommittedCarryovers) {
      await ctx.trx
        .updateTable('ludy_hr.leave_carryover_entry')
        .set({
          used_carried_days: money(prior.carried_days).toDecimalPlaces(2).toFixed(),
          status: 'expired',
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', prior.id)
        .where('status', '=', 'committed')
        .execute();
    }

    const saved = await ctx.trx
      .insertInto('ludy_hr.leave_carryover_entry')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: emp.legal_entity_id,
        employee_id: emp.id,
        from_year: year,
        to_year: year,
        unused_days: storedDays,
        carried_days: '0.00',
        used_carried_days: '0.00',
        expires_on: asOfDate,
        payout_days: storedDays,
        payout_amount: storedAmount,
        max_carryover_days: '0.00',
        annual_days_default: money(annualDaysDefault).toDecimalPlaces(2).toFixed(),
        status: 'settled',
        payroll_adjustment_id: adj.id,
        adjustment_month: input.adjustmentMonth,
        created_by: userId,
        committed_by: userId,
        committed_at: ctx.now,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    const [view] = await loadCarryoverViews(ctx, { entryIds: [saved.id], limit: 1 });
    if (!view) throw carryoverNotFound();

    ctx.audit({
      entryId: saved.id,
      employeeId: emp.id,
      legalEntityId: emp.legal_entity_id,
      payrollAdjustmentId: adj.id,
      adjustmentMonth: input.adjustmentMonth,
      status: 'settled',
    });

    return {
      entry: view,
      payrollAdjustmentId: adj.id,
      adjustmentMonth: input.adjustmentMonth,
      payoutDays: view.payoutDays,
      payoutAmount: view.payoutAmount,
    };
  },
});

export const leaveCarryoverCancel = defineCommand({
  name: 'hr.payroll.leave.carryover.cancel',
  input: zHrLeaveCarryoverCancel,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { entryId: string }) => ({ type: 'hr.leave_carryover_entry', id: input.entryId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'leave_carryover_entry', ['status', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_leave_entry', ['days', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<HrLeaveCarryoverCancelResult> => {
    userOf(ctx.actor);
    const preRead = await ctx.trx
      .selectFrom('ludy_hr.leave_carryover_entry as lce')
      .select(['lce.id', 'lce.employee_id'])
      .where('lce.org_id', '=', ctx.orgId)
      .where('lce.id', '=', input.entryId)
      .where(legalEntityScopeSql('lce.legal_entity_id'))
      .executeTakeFirst();
    if (!preRead) throw carryoverNotFound();

    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.leave_carryover_entry as lce')
      .innerJoin('ludy_hr.payroll_employee as pe', (join) =>
        join.onRef('pe.org_id', '=', 'lce.org_id').onRef('pe.id', '=', 'lce.employee_id'),
      )
      .select([
        'lce.id',
        'lce.employee_id',
        'lce.to_year',
        'lce.carried_days',
        'lce.status',
        'lce.payroll_adjustment_id',
        'pe.erased_at',
      ])
      .where('lce.org_id', '=', ctx.orgId)
      .where('lce.id', '=', input.entryId)
      .where(legalEntityScopeSql('lce.legal_entity_id'))
      .executeTakeFirst();
    if (!existing) throw carryoverNotFound();
    if (existing.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã được xóa theo yêu cầu');
    }

    if (existing.status !== 'preview' && existing.status !== 'committed') {
      throw new DomainError(
        'HR_CARRYOVER_INVALID_STATE',
        409,
        'Chỉ hủy được bản ghi chuyển phép ở trạng thái xem trước hoặc đã chốt',
      );
    }
    if (existing.payroll_adjustment_id !== null) {
      throw new DomainError(
        'HR_CARRYOVER_ALREADY_SETTLED',
        409,
        'Không thể hủy bản ghi đã gắn khoản thanh toán phép dư',
      );
    }

    if (existing.status === 'committed') {
      await trimOpeningBalanceForCarryover(ctx, existing.employee_id, existing.to_year, money(existing.carried_days));
    }

    const updated = await ctx.trx
      .updateTable('ludy_hr.leave_carryover_entry')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .where('status', 'in', ['preview', 'committed'])
      .returning('id')
      .executeTakeFirst();
    if (!updated) throw carryoverNotFound();

    ctx.audit({
      entryId: existing.id,
      employeeId: existing.employee_id,
      status: 'cancelled',
    });

    return {
      entryId: existing.id,
      status: 'cancelled',
    };
  },
});

export const hrLeaveCarryoverCommands = [
  leaveCarryoverPreview,
  leaveCarryoverCommit,
  leaveCarryoverExpire,
  leaveCarryoverSettle,
  leaveCarryoverSettleOffboarding,
  leaveCarryoverCancel,
] as const;

export const hrLeaveCarryoverQueries = [leaveCarryoverList] as const;
