// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 8C (#5424): recurring PIT-split monthly contract allowances (`ludy_hr.recurring_allowance`),
// KPI bonus & sales commission entries (`ludy_hr.kpi_commission_entry`), interactive `decimal.js`
// salary raise simulator (`hr.payroll.raise.simulate` / `hr.payroll.raise.apply`), self-service
// compensation summary (`hr.self.compensation.list`), and anonymized source/audit for AI Coworker Ly
// (`hr.raise_impact_summary`).
//
// Zero raw money amounts ever enter `ctx.audit` (audit rows reach WORM archive). All money arithmetic
// runs through `decimal.js` (`@ludy/l10n-vn`), never JS numbers.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  calculatePayroll,
  calculatePerWorkedDayAllowance,
  Decimal,
  listRulesUsed,
  money,
  PAYROLL_RULES,
  PayrollRefusedError,
  resolveRecurringAllowanceCap,
  ruleInForce,
  sum,
  toMoney,
  type PayrollEmployment,
  type PayrollMonthInputs,
} from '@ludy/l10n-vn';
import {
  auditValue,
  HR_DEFAULT_WORKING_DAYS,
  HR_ERASED_NAME,
  tableWrite,
  zHrKpiCommissionCreate,
  zHrKpiCommissionDecide,
  zHrKpiCommissionList,
  zHrKpiCommissionRef,
  zHrKpiCommissionUpdate,
  zHrRaiseAiStatusAsk,
  zHrRaiseApplyInput,
  zHrRaiseImpactAsk,
  zHrRaiseImpactAudit,
  zHrRaiseSimulateAsk,
  zHrRecurringAllowanceCreate,
  zHrRecurringAllowanceList,
  zHrRecurringAllowanceRef,
  zHrRecurringAllowanceUpdate,
  zHrSelfCompensationAsk,
  type HrKpiCommissionActionResult,
  type HrKpiCommissionView,
  type HrPayrollInputs,
  type HrRaiseApplyInput,
  type HrRaiseImpactAsk,
  type HrRaiseImpactAudit,
  type HrRaiseMode,
  type HrRaiseSimulateAsk,
  type HrRaiseSimulateResult,
  type HrRaiseSimulateRow,
  type HrRecurringAllowanceActionResult,
  type HrRecurringAllowanceCode,
  type HrRecurringAllowanceView,
  type HrSelfCompensationResult,
  type HrWritten,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import {
  EMPLOYMENT,
  EMPLOYMENT_COLUMNS,
  loadEmployee,
  lockEmployeeErasure,
  MANAGERS,
  requireActive,
  userOf,
  vietnamDay,
} from './employees.ts';
import { resolveSelfEmployee } from './leave-requests.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso, monthEnd, monthStart, termsInForceForMonth } from './payroll-dates.ts';
import {
  LINE_UPDATE_COLUMNS,
  lockOvertimeRun,
  normalizeStage8cInputMoney,
  syncEmployeeDraftPayrollStage8c,
} from './payroll-run.ts';
import {
  assertDraftOrNoPayrollRun,
  assertStage6bNotSelfApprover,
  isSoleOwnerOrg,
  isoTimestamp,
  loadActiveEmployeeStatus,
  normalizeStage6bMoney,
  requireStage6bRole,
} from './stage6b-shared.ts';

const STAFF_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member'];
const UNASSIGNED_DEPT_KEY = '__unassigned__';
const UNASSIGNED_DEPT_VI = 'Chưa phân phòng ban';
const UNASSIGNED_DEPT_EN = 'Unassigned';

const allowanceNotFound = () =>
  new DomainError('HR_RECURRING_ALLOWANCE_NOT_FOUND', 404, 'Không tìm thấy khoản phụ cấp định kỳ này');
const kpiNotFound = () =>
  new DomainError('HR_KPI_COMMISSION_NOT_FOUND', 404, 'Không tìm thấy khoản thưởng KPI hoặc hoa hồng này');
const kpiInvalidState = (message: string) => new DomainError('HR_KPI_COMMISSION_INVALID_STATE', 409, message);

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

// Compare at payroll-month granularity (`YYYY-MM`) to match payroll-run's full-month overlap load.
export function dateRangesOverlap(
  aFrom: string | null,
  aTo: string | null,
  bFrom: string | null,
  bTo: string | null,
): boolean {
  const aStart = aFrom === null ? null : aFrom.slice(0, 7);
  const aEnd = aTo === null ? null : aTo.slice(0, 7);
  const bStart = bFrom === null ? null : bFrom.slice(0, 7);
  const bEnd = bTo === null ? null : bTo.slice(0, 7);
  const aStartsBeforeBEnds = bEnd === null || aStart === null || aStart <= bEnd;
  const aEndsAfterBStarts = aEnd === null || bStart === null || aEnd >= bStart;
  return aStartsBeforeBEnds && aEndsAfterBStarts;
}

export function resolveValidatedAllowanceSplit(
  code: HrRecurringAllowanceCode,
  amountInput: string,
  explicitExemptInput: string | undefined,
  refMonth: string,
): { amount: string; taxExemptAmount: string; capLimit: string; capRuleId: string | null } {
  const amount = money(amountInput).toDecimalPlaces(2);
  if (!amount.greaterThan(0)) {
    throw new DomainError('HR_ALLOWANCE_AMOUNT_INVALID', 422, 'Số tiền phụ cấp phải lớn hơn 0');
  }
  const capInfo = resolveRecurringAllowanceCap(code, refMonth, PAYROLL_RULES);
  const capDec = money(capInfo.cap);

  let exempt: InstanceType<typeof Decimal>;
  if (explicitExemptInput === undefined) {
    exempt = amount.lessThanOrEqualTo(capDec) ? amount : capDec;
  } else {
    exempt = money(explicitExemptInput).toDecimalPlaces(2);
    if (exempt.isNegative() || exempt.greaterThan(amount)) {
      throw new DomainError(
        'HR_ALLOWANCE_EXEMPT_EXCEEDS_AMOUNT',
        422,
        'Phần miễn thuế TNCN không được âm hoặc lớn hơn tổng mức phụ cấp',
      );
    }
    if (capDec.isZero() && exempt.greaterThan(0)) {
      throw new DomainError(
        'HR_ALLOWANCE_EXEMPT_NOT_SUPPORTED',
        422,
        'Nhóm phụ cấp này tính toàn bộ vào thu nhập chịu thuế TNCN (phần miễn thuế = 0)',
      );
    }
    if (exempt.greaterThan(capDec)) {
      throw new DomainError(
        'HR_ALLOWANCE_EXEMPT_CAP_EXCEEDED',
        422,
        `Phần miễn thuế TNCN vượt mức trần quy định (${capInfo.cap} đ/tháng)`,
        { capLimit: capInfo.cap, code },
      );
    }
  }

  return {
    amount: amount.toFixed(),
    taxExemptAmount: exempt.toFixed(),
    capLimit: capInfo.cap,
    capRuleId: capInfo.ruleId,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// 1. Recurring PIT-split allowances (`ludy_hr.recurring_allowance`)
// ---------------------------------------------------------------------------------------------------------------------

export const recurringAllowanceList = defineQuery({
  name: 'hr.payroll.allowance.list',
  input: zHrRecurringAllowanceList,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrRecurringAllowanceView[]> => {
    userOf(ctx.actor);
    if (input.legalEntityId !== undefined) {
      await resolveScopedEntity(ctx, input.legalEntityId);
    }
    const refMonth = input.month ?? vietnamDay(new Date()).slice(0, 7);
    const mStart = input.month ? monthStart(input.month) : null;
    const mEnd = input.month ? monthEnd(input.month) : null;

    let q = ctx.trx
      .selectFrom('ludy_hr.recurring_allowance as a')
      .leftJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'a.org_id').onRef('e.id', '=', 'a.employee_id'),
      )
      .select([
        'a.id',
        'a.legal_entity_id',
        'a.employee_id',
        'e.display_name as employee_name',
        'a.code',
        'a.label',
        'a.amount',
        'a.tax_exempt_amount',
        'a.calc_basis',
        'a.prorate_cap_days',
        'a.named_in_contract',
        'a.active',
        'a.effective_from',
        'a.effective_to',
        'a.note',
        'a.created_at',
        'a.updated_at',
      ])
      .where('a.org_id', '=', ctx.orgId);

    if (input.legalEntityId !== undefined) q = q.where('a.legal_entity_id', '=', input.legalEntityId);
    if (input.employeeId !== undefined) q = q.where('a.employee_id', '=', input.employeeId);
    if (input.activeOnly) q = q.where('a.active', '=', true);

    const rows = await q.orderBy('a.active', 'desc').orderBy('a.created_at', 'desc').limit(input.limit).execute();

    const filtered = rows.filter((row) => {
      if (mStart !== null && mEnd !== null) {
        if (row.effective_from !== null && iso(row.effective_from) > mEnd) return false;
        if (row.effective_to !== null && iso(row.effective_to) < mStart) return false;
      }
      return true;
    });

    return filtered.map((row) => {
      const capInfo = resolveRecurringAllowanceCap(row.code, refMonth, PAYROLL_RULES);
      const amount = normalizeStage8cInputMoney(row.amount);
      const taxExemptAmount = normalizeStage8cInputMoney(row.tax_exempt_amount);
      const taxableAmount = normalizeStage8cInputMoney(money(row.amount).minus(row.tax_exempt_amount).toFixed());
      const effectiveExemptForCap =
        row.calc_basis === 'per_worked_day'
          ? money(row.tax_exempt_amount).times(row.prorate_cap_days ?? HR_DEFAULT_WORKING_DAYS)
          : money(row.tax_exempt_amount);
      return {
        id: row.id,
        legalEntityId: row.legal_entity_id,
        employeeId: row.employee_id,
        employeeName: row.employee_name ?? HR_ERASED_NAME,
        code: row.code,
        label: row.label,
        amount,
        taxExemptAmount,
        taxableAmount,
        calcBasis: row.calc_basis,
        prorateCapDays: row.prorate_cap_days === null ? null : normalizeStage8cInputMoney(row.prorate_cap_days),
        capLimit: capInfo.cap,
        capExceeded: effectiveExemptForCap.greaterThan(capInfo.cap),
        capRuleId: capInfo.ruleId,
        namedInContract: row.named_in_contract,
        active: row.active,
        effectiveFrom: row.effective_from === null ? null : iso(row.effective_from),
        effectiveTo: row.effective_to === null ? null : iso(row.effective_to),
        note: row.note,
        createdAt: isoTimestamp(row.created_at) ?? new Date().toISOString(),
        updatedAt: isoTimestamp(row.updated_at) ?? new Date().toISOString(),
      };
    });
  },
});

/**
 * Pre-acquires `lockOvertimeRun` for all open draft payroll runs of the given legal entities
 * (plus any explicit `(legalEntityId, month)` pairs) in deterministic sorted order.
 * Callers MUST invoke this BEFORE acquiring `lockManagerGraph` or `lockEmployeeErasure`
 * so `syncOpenDraftRunsForEmployeeAllowances` never deadlocks with `kpiCommissionApprove`.
 */
export async function lockOpenDraftRunsForEntities(
  trx: Parameters<typeof syncEmployeeDraftPayrollStage8c>[0]['trx'],
  orgId: string,
  entityIds: readonly string[],
  extraEntityMonths: readonly { legalEntityId: string; month: string }[] = [],
): Promise<void> {
  const uniqueEntities = Array.from(new Set(entityIds));
  const lockKeys = new Set<string>();
  for (const em of extraEntityMonths) {
    lockKeys.add(`${em.legalEntityId}|${em.month}`);
  }
  if (uniqueEntities.length > 0) {
    const draftRuns = await trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['legal_entity_id', 'month'])
      .where('org_id', '=', orgId)
      .where('legal_entity_id', 'in', uniqueEntities)
      .where('status', '=', 'draft')
      .orderBy('legal_entity_id', 'asc')
      .orderBy('month', 'asc')
      .execute();
    for (const r of draftRuns) {
      lockKeys.add(`${r.legal_entity_id}|${r.month}`);
    }
  }
  for (const key of Array.from(lockKeys).sort()) {
    const [entityId, month] = key.split('|');
    await lockOvertimeRun(trx, orgId, entityId!, month!);
  }
}

export async function syncOpenDraftRunsForEmployeeAllowances(
  ctx: Parameters<typeof syncEmployeeDraftPayrollStage8c>[0],
  legalEntityId: string,
  employeeId: string,
): Promise<number> {
  const draftRuns = await ctx.trx
    .selectFrom('ludy_hr.payroll_run')
    .select(['month'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('status', '=', 'draft')
    .orderBy('month', 'asc')
    .limit(12)
    .execute();
  let syncedCount = 0;
  for (const r of draftRuns) {
    await lockOvertimeRun(ctx.trx, ctx.orgId, legalEntityId, r.month);
    const res = await syncEmployeeDraftPayrollStage8c(ctx, legalEntityId, r.month, employeeId);
    if (res.synced) syncedCount += 1;
  }
  return syncedCount;
}

export const recurringAllowanceCreate = defineCommand({
  name: 'hr.payroll.allowance.create',
  input: zHrRecurringAllowanceCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'recurring_allowance', [
      'id',
      'legal_entity_id',
      'employee_id',
      'code',
      'label',
      'amount',
      'tax_exempt_amount',
      'calc_basis',
      'prorate_cap_days',
      'named_in_contract',
      'active',
      'effective_from',
      'effective_to',
      'note',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'kpi_commission_entry', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_line', [...LINE_UPDATE_COLUMNS]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_run', ['updated_at']),
  ],
  handler: async (ctx, input): Promise<HrRecurringAllowanceActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const preEmp = await loadActiveEmployeeStatus(ctx.trx, ctx.orgId, input.employeeId);
    if (!preEmp) throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên này');
    await resolveScopedEntity(ctx, preEmp.legal_entity_id);
    // Canonical lock order matching job-pay-changes.ts and addendum-esign.ts:
    // open draft payroll runs -> employee erasure -> employee row FOR UPDATE.
    await lockOpenDraftRunsForEntities(ctx.trx, ctx.orgId, [preEmp.legal_entity_id]);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, input.employeeId);
    const emp = await loadEmployee(ctx, input.employeeId);
    if (emp.legal_entity_id !== preEmp.legal_entity_id) {
      throw new DomainError('RETRY', 409, 'Xung đột đồng thời, hãy thử lại');
    }
    requireActive(emp);

    if (input.calcBasis === 'flat_monthly' && input.prorateCapDays !== undefined && input.prorateCapDays !== null) {
      throw new DomainError(
        'HR_ALLOWANCE_PRORATE_CAP_INVALID',
        422,
        'Trần số ngày công chỉ áp dụng cho phụ cấp tính theo ngày công thực tế',
      );
    }

    const refMonth = input.effectiveFrom ? input.effectiveFrom.slice(0, 7) : vietnamDay(ctx.now).slice(0, 7);
    const split = resolveValidatedAllowanceSplit(input.code, input.amount, input.taxExemptAmount, refMonth);

    if (input.code !== 'other') {
      const existingActive = await ctx.trx
        .selectFrom('ludy_hr.recurring_allowance')
        .select(['id', 'effective_from', 'effective_to'])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', emp.id)
        .where('code', '=', input.code)
        .where('active', '=', true)
        .execute();
      const dup = existingActive.find((r) =>
        dateRangesOverlap(
          r.effective_from !== null ? iso(r.effective_from) : null,
          r.effective_to !== null ? iso(r.effective_to) : null,
          input.effectiveFrom ?? null,
          input.effectiveTo ?? null,
        ),
      );
      if (dup) {
        throw new DomainError(
          'HR_ALLOWANCE_DUPLICATE_ACTIVE',
          409,
          'Nhân viên này đã có khoản phụ cấp định kỳ cùng loại trùng khoảng thời gian hiệu lực',
        );
      }
    }

    let inserted: { id: string; active: boolean };
    try {
      inserted = await ctx.trx
        .insertInto('ludy_hr.recurring_allowance')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: emp.legal_entity_id,
          employee_id: emp.id,
          code: input.code,
          label: input.label.replace(/\u2014/g, '-'),
          amount: split.amount,
          tax_exempt_amount: split.taxExemptAmount,
          calc_basis: input.calcBasis,
          prorate_cap_days: input.calcBasis === 'per_worked_day' ? (input.prorateCapDays ?? null) : null,
          named_in_contract: input.namedInContract,
          active: true,
          effective_from: input.effectiveFrom ?? null,
          effective_to: input.effectiveTo ?? null,
          note: input.note ? input.note.replace(/\u2014/g, '-') : null,
          created_by: callerUserId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(['id', 'active'])
        .executeTakeFirstOrThrow();
    } catch (error) {
      const pg = error as { code?: string };
      if (pg.code === '23505') {
        throw new DomainError(
          'HR_ALLOWANCE_DUPLICATE_ACTIVE',
          409,
          'Nhân viên này đã có khoản phụ cấp định kỳ cùng loại đang hiệu lực',
        );
      }
      throw error;
    }

    const syncedDraftRuns = await syncOpenDraftRunsForEmployeeAllowances(ctx, emp.legal_entity_id, emp.id);
    ctx.audit({
      allowanceId: inserted.id,
      employeeId: emp.id,
      code: input.code,
      calcBasis: input.calcBasis,
      namedInContract: input.namedInContract,
      active: inserted.active,
      syncedDraftRuns,
    });
    return { allowanceId: inserted.id, active: inserted.active };
  },
});

export const recurringAllowanceUpdate = defineCommand({
  name: 'hr.payroll.allowance.update',
  input: zHrRecurringAllowanceUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { allowanceId: string }) => ({ type: 'hr.recurring_allowance', id: input.allowanceId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'recurring_allowance', [
      'label',
      'amount',
      'tax_exempt_amount',
      'calc_basis',
      'prorate_cap_days',
      'named_in_contract',
      'active',
      'effective_from',
      'effective_to',
      'note',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'kpi_commission_entry', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_line', [...LINE_UPDATE_COLUMNS]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_run', ['updated_at']),
  ],
  handler: async (ctx, input): Promise<HrRecurringAllowanceActionResult> => {
    userOf(ctx.actor);
    const preRead = await ctx.trx
      .selectFrom('ludy_hr.recurring_allowance')
      .select(['id', 'legal_entity_id', 'employee_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.allowanceId)
      .executeTakeFirst();
    if (!preRead) throw allowanceNotFound();
    await resolveScopedEntity(ctx, preRead.legal_entity_id);

    // Canonical lock order matching job-pay-changes.ts and addendum-esign.ts:
    // open draft payroll runs -> employee erasure -> employee row FOR UPDATE -> allowance row FOR UPDATE.
    await lockOpenDraftRunsForEntities(ctx.trx, ctx.orgId, [preRead.legal_entity_id]);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);
    const emp = await loadEmployee(ctx, preRead.employee_id);
    if (emp.legal_entity_id !== preRead.legal_entity_id) {
      throw new DomainError('RETRY', 409, 'Xung đột đồng thời, hãy thử lại');
    }
    requireActive(emp);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.recurring_allowance')
      .select([
        'id',
        'legal_entity_id',
        'employee_id',
        'code',
        'label',
        'amount',
        'tax_exempt_amount',
        'calc_basis',
        'prorate_cap_days',
        'named_in_contract',
        'active',
        'effective_from',
        'effective_to',
        'note',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.allowanceId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw allowanceNotFound();
    if (existing.employee_id !== preRead.employee_id || existing.legal_entity_id !== preRead.legal_entity_id) {
      throw new DomainError('RETRY', 409, 'Xung đột đồng thời, hãy thử lại');
    }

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
        'HR_ALLOWANCE_DATES_INVALID',
        422,
        'Ngày kết thúc hiệu lực phải bằng hoặc sau ngày bắt đầu hiệu lực',
      );
    }

    const nextCalcBasis = input.calcBasis ?? existing.calc_basis;
    if (input.calcBasis !== undefined && input.calcBasis !== existing.calc_basis && input.amount === undefined) {
      throw new DomainError(
        'HR_ALLOWANCE_PRORATE_CAP_INVALID',
        422,
        'Khi đổi cách tính phụ cấp giữa cố định tháng và theo ngày công, cần nhập lại mức phụ cấp mới',
      );
    }
    if (nextCalcBasis === 'flat_monthly' && input.prorateCapDays !== undefined && input.prorateCapDays !== null) {
      throw new DomainError(
        'HR_ALLOWANCE_PRORATE_CAP_INVALID',
        422,
        'Trần số ngày công chỉ áp dụng cho phụ cấp tính theo ngày công thực tế',
      );
    }

    const refMonth = nextEffectiveFrom ? nextEffectiveFrom.slice(0, 7) : vietnamDay(ctx.now).slice(0, 7);
    const targetAmount = input.amount ?? existing.amount;
    const targetExempt =
      input.taxExemptAmount !== undefined
        ? input.taxExemptAmount
        : input.amount !== undefined &&
            (input.calcBasis !== undefined && input.calcBasis !== existing.calc_basis ||
              money(existing.tax_exempt_amount).greaterThan(input.amount))
          ? undefined
          : existing.tax_exempt_amount;
    const split = resolveValidatedAllowanceSplit(existing.code, targetAmount, targetExempt, refMonth);
    const nextProrateCapDays =
      nextCalcBasis === 'flat_monthly'
        ? null
        : input.prorateCapDays !== undefined
          ? input.prorateCapDays
          : existing.prorate_cap_days;

    const nextActive = input.active ?? existing.active;
    if (nextActive && !existing.active && existing.code !== 'other') {
      const existingActive = await ctx.trx
        .selectFrom('ludy_hr.recurring_allowance')
        .select(['id', 'effective_from', 'effective_to'])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', emp.id)
        .where('code', '=', existing.code)
        .where('active', '=', true)
        .where('id', '!=', existing.id)
        .execute();
      const dup = existingActive.find((r) =>
        dateRangesOverlap(
          r.effective_from !== null ? iso(r.effective_from) : null,
          r.effective_to !== null ? iso(r.effective_to) : null,
          nextEffectiveFrom,
          nextEffectiveTo,
        ),
      );
      if (dup) {
        throw new DomainError(
          'HR_ALLOWANCE_DUPLICATE_ACTIVE',
          409,
          'Nhân viên này đã có khoản phụ cấp định kỳ cùng loại trùng khoảng thời gian hiệu lực',
        );
      }
    }

    try {
      await ctx.trx
        .updateTable('ludy_hr.recurring_allowance')
        .set({
          label: input.label !== undefined ? input.label.replace(/\u2014/g, '-') : existing.label,
          amount: split.amount,
          tax_exempt_amount: split.taxExemptAmount,
          calc_basis: nextCalcBasis,
          prorate_cap_days: nextProrateCapDays,
          named_in_contract: input.namedInContract ?? existing.named_in_contract,
          active: nextActive,
          effective_from: nextEffectiveFrom,
          effective_to: nextEffectiveTo,
          note:
            input.note !== undefined
              ? input.note === null
                ? null
                : input.note.replace(/\u2014/g, '-')
              : existing.note,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    } catch (error) {
      const pg = error as { code?: string };
      if (pg.code === '23505') {
        throw new DomainError(
          'HR_ALLOWANCE_DUPLICATE_ACTIVE',
          409,
          'Nhân viên này đã có khoản phụ cấp định kỳ cùng loại đang hiệu lực',
        );
      }
      throw error;
    }

    const syncedDraftRuns = await syncOpenDraftRunsForEmployeeAllowances(ctx, emp.legal_entity_id, emp.id);
    ctx.audit({
      allowanceId: existing.id,
      employeeId: emp.id,
      code: existing.code,
      calcBasis: nextCalcBasis,
      active: nextActive,
      syncedDraftRuns,
    });
    return { allowanceId: existing.id, active: nextActive };
  },
});

export const recurringAllowanceDeactivate = defineCommand({
  name: 'hr.payroll.allowance.deactivate',
  input: zHrRecurringAllowanceRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { allowanceId: string }) => ({ type: 'hr.recurring_allowance', id: input.allowanceId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'recurring_allowance', ['active', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'kpi_commission_entry', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_line', [...LINE_UPDATE_COLUMNS]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_run', ['updated_at']),
  ],
  handler: async (ctx, input): Promise<HrRecurringAllowanceActionResult> => {
    userOf(ctx.actor);
    const preRead = await ctx.trx
      .selectFrom('ludy_hr.recurring_allowance')
      .select(['id', 'legal_entity_id', 'employee_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.allowanceId)
      .executeTakeFirst();
    if (!preRead) throw allowanceNotFound();
    await resolveScopedEntity(ctx, preRead.legal_entity_id);

    // Canonical lock order matching job-pay-changes.ts and addendum-esign.ts:
    // open draft payroll runs -> employee erasure -> employee row FOR UPDATE -> allowance row FOR UPDATE.
    await lockOpenDraftRunsForEntities(ctx.trx, ctx.orgId, [preRead.legal_entity_id]);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);
    const emp = await loadEmployee(ctx, preRead.employee_id);
    if (emp.legal_entity_id !== preRead.legal_entity_id) {
      throw new DomainError('RETRY', 409, 'Xung đột đồng thời, hãy thử lại');
    }

    const existing = await ctx.trx
      .selectFrom('ludy_hr.recurring_allowance')
      .select(['id', 'legal_entity_id', 'employee_id', 'code', 'active'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.allowanceId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw allowanceNotFound();
    if (existing.employee_id !== preRead.employee_id || existing.legal_entity_id !== preRead.legal_entity_id) {
      throw new DomainError('RETRY', 409, 'Xung đột đồng thời, hãy thử lại');
    }

    if (existing.active) {
      await ctx.trx
        .updateTable('ludy_hr.recurring_allowance')
        .set({ active: false, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    }
    const syncedDraftRuns = await syncOpenDraftRunsForEmployeeAllowances(
      ctx,
      existing.legal_entity_id,
      existing.employee_id,
    );
    ctx.audit({
      allowanceId: existing.id,
      employeeId: existing.employee_id,
      code: existing.code,
      active: false,
      syncedDraftRuns,
    });
    return { allowanceId: existing.id, active: false };
  },
});

// ---------------------------------------------------------------------------------------------------------------------
// 2. KPI bonuses & sales commissions (`ludy_hr.kpi_commission_entry`)
// ---------------------------------------------------------------------------------------------------------------------

export const kpiCommissionList = defineQuery({
  name: 'hr.payroll.kpi.list',
  input: zHrKpiCommissionList,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrKpiCommissionView[]> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
    if (input.legalEntityId !== undefined) {
      await resolveScopedEntity(ctx, input.legalEntityId);
    }

    let q = ctx.trx
      .selectFrom('ludy_hr.kpi_commission_entry as k')
      .leftJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'k.org_id').onRef('e.id', '=', 'k.employee_id'),
      )
      .select([
        'k.id',
        'k.legal_entity_id',
        'k.employee_id',
        'e.display_name as employee_name',
        'e.user_id as employee_user_id',
        'k.period_month',
        'k.kind',
        'k.amount',
        'k.title',
        'k.note',
        'k.status',
        'k.reviewed_by',
        'k.reviewed_at',
        'k.decision_note',
        'k.payroll_run_id',
        'k.created_by',
        'k.created_at',
        'k.updated_at',
      ])
      .where('k.org_id', '=', ctx.orgId);

    if (input.legalEntityId !== undefined) q = q.where('k.legal_entity_id', '=', input.legalEntityId);
    if (input.periodMonth !== undefined) q = q.where('k.period_month', '=', input.periodMonth);
    if (input.employeeId !== undefined) q = q.where('k.employee_id', '=', input.employeeId);
    if (input.status !== undefined) q = q.where('k.status', '=', input.status);

    const rows = await q.orderBy('k.created_at', 'desc').limit(input.limit).execute();
    const soleOwnerOpc = await isSoleOwnerOrg(ctx.trx, ctx.orgId, callerUserId, role);

    return rows.map((row) => {
      const isSelf = row.created_by === callerUserId || row.employee_user_id === callerUserId;
      return {
        id: row.id,
        legalEntityId: row.legal_entity_id,
        employeeId: row.employee_id,
        employeeName: row.employee_name ?? HR_ERASED_NAME,
        periodMonth: row.period_month,
        kind: row.kind,
        amount: normalizeStage8cInputMoney(row.amount),
        title: row.title,
        note: row.note,
        status: row.status,
        reviewedBy: row.reviewed_by,
        reviewedAt: isoTimestamp(row.reviewed_at),
        decisionNote: row.decision_note,
        payrollRunId: row.payroll_run_id,
        createdBy: row.created_by,
        createdAt: isoTimestamp(row.created_at) ?? new Date().toISOString(),
        updatedAt: isoTimestamp(row.updated_at) ?? new Date().toISOString(),
        canApprove: row.status === 'draft' && (!isSelf || soleOwnerOpc),
        canEdit: row.status === 'draft',
        canCancel: row.status === 'draft',
      };
    });
  },
});

export const kpiCommissionCreate = defineCommand({
  name: 'hr.payroll.kpi.create',
  input: zHrKpiCommissionCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'kpi_commission_entry', [
      'id',
      'legal_entity_id',
      'employee_id',
      'period_month',
      'kind',
      'amount',
      'title',
      'note',
      'status',
      'review_participant_id',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrKpiCommissionActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const preEmp = await loadActiveEmployeeStatus(ctx.trx, ctx.orgId, input.employeeId);
    if (!preEmp) throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên');
    await lockOvertimeRun(ctx.trx, ctx.orgId, preEmp.legal_entity_id, input.periodMonth);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, input.employeeId);
    const emp = await loadEmployee(ctx, input.employeeId);
    requireActive(emp);
    await resolveScopedEntity(ctx, emp.legal_entity_id);
    await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, emp.legal_entity_id, input.periodMonth);

    const amount = normalizeStage6bMoney(input.amount);
    const inserted = await ctx.trx
      .insertInto('ludy_hr.kpi_commission_entry')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: emp.legal_entity_id,
        employee_id: emp.id,
        period_month: input.periodMonth,
        kind: input.kind,
        amount,
        title: input.title ? input.title.replace(/\u2014/g, '-') : null,
        note: input.note ? input.note.replace(/\u2014/g, '-') : null,
        status: 'draft',
        review_participant_id: null,
        created_by: callerUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'status'])
      .executeTakeFirstOrThrow();

    ctx.audit({
      entryId: inserted.id,
      employeeId: emp.id,
      periodMonth: input.periodMonth,
      kind: input.kind,
      status: inserted.status,
    });
    return { entryId: inserted.id, status: inserted.status };
  },
});

export const kpiCommissionUpdate = defineCommand({
  name: 'hr.payroll.kpi.update',
  input: zHrKpiCommissionUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { entryId: string }) => ({ type: 'hr.kpi_commission_entry', id: input.entryId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'kpi_commission_entry', ['amount', 'title', 'note', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<HrKpiCommissionActionResult> => {
    userOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_hr.kpi_commission_entry')
      .select(['id', 'legal_entity_id', 'employee_id', 'period_month', 'amount', 'title', 'note', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.entryId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw kpiNotFound();
    if (existing.status !== 'draft') {
      throw kpiInvalidState('Chỉ chỉnh sửa được khoản thưởng KPI hoặc hoa hồng đang ở trạng thái nháp');
    }
    await lockEmployeeErasure(ctx.trx, ctx.orgId, existing.employee_id);
    const emp = await loadEmployee(ctx, existing.employee_id);
    requireActive(emp);
    await resolveScopedEntity(ctx, existing.legal_entity_id);
    await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, existing.legal_entity_id, existing.period_month);

    const amount = input.amount !== undefined ? normalizeStage6bMoney(input.amount) : existing.amount;
    await ctx.trx
      .updateTable('ludy_hr.kpi_commission_entry')
      .set({
        amount,
        title:
          input.title !== undefined
            ? input.title === null
              ? null
              : input.title.replace(/\u2014/g, '-')
            : existing.title,
        note:
          input.note !== undefined
            ? input.note === null
              ? null
              : input.note.replace(/\u2014/g, '-')
            : existing.note,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .where('status', '=', 'draft')
      .execute();

    ctx.audit({
      entryId: existing.id,
      employeeId: existing.employee_id,
      periodMonth: existing.period_month,
      status: 'draft',
    });
    return { entryId: existing.id, status: 'draft' };
  },
});

export const kpiCommissionApprove = defineCommand({
  name: 'hr.payroll.kpi.approve',
  input: zHrKpiCommissionDecide,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { entryId: string }) => ({ type: 'hr.kpi_commission_entry', id: input.entryId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'kpi_commission_entry', [
      'status',
      'reviewed_by',
      'reviewed_at',
      'decision_note',
      'payroll_run_id',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_line', [...LINE_UPDATE_COLUMNS]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_run', ['updated_at']),
  ],
  handler: async (ctx, input): Promise<HrKpiCommissionActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
    const preRead = await ctx.trx
      .selectFrom('ludy_hr.kpi_commission_entry')
      .select(['id', 'legal_entity_id', 'employee_id', 'period_month'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.entryId)
      .executeTakeFirst();
    if (!preRead) throw kpiNotFound();

    await lockOvertimeRun(ctx.trx, ctx.orgId, preRead.legal_entity_id, preRead.period_month);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);
    await resolveScopedEntity(ctx, preRead.legal_entity_id);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.kpi_commission_entry')
      .select(['id', 'legal_entity_id', 'employee_id', 'period_month', 'kind', 'status', 'created_by'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.entryId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw kpiNotFound();
    if (existing.status !== 'draft') {
      throw kpiInvalidState('Chỉ duyệt được khoản thưởng KPI hoặc hoa hồng đang ở trạng thái nháp');
    }

    const emp = await loadActiveEmployeeStatus(ctx.trx, ctx.orgId, existing.employee_id);
    if (!emp || emp.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã được xóa theo yêu cầu');
    }
    await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, existing.legal_entity_id, existing.period_month);

    const selfApproved = await assertStage6bNotSelfApprover(
      ctx.trx,
      ctx.orgId,
      callerUserId,
      role,
      existing.employee_id,
      existing.created_by,
      true,
    );

    const updated = await ctx.trx
      .updateTable('ludy_hr.kpi_commission_entry')
      .set({
        status: 'approved',
        reviewed_by: callerUserId,
        reviewed_at: ctx.now,
        ...(input.note !== undefined ? { decision_note: input.note.replace(/\u2014/g, '-') } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.entryId)
      .where('status', '=', 'draft')
      .returning('id')
      .executeTakeFirst();
    if (!updated) throw kpiInvalidState('Trạng thái khoản thưởng KPI/hoa hồng đã thay đổi, vui lòng thử lại');

    const syncRes = await syncEmployeeDraftPayrollStage8c(
      ctx,
      existing.legal_entity_id,
      existing.period_month,
      existing.employee_id,
    );
    const payrollSynced = !syncRes.skippedManualOverride && syncRes.syncedKpi;
    const payrollSyncSkippedReason = syncRes.skippedManualOverride ? ('manual_override' as const) : undefined;

    ctx.audit({
      entryId: existing.id,
      employeeId: existing.employee_id,
      periodMonth: existing.period_month,
      kind: existing.kind,
      status: 'approved',
      selfApproved,
      payrollSynced,
      ...(payrollSyncSkippedReason ? { payrollSyncSkippedReason } : {}),
    });
    return {
      entryId: existing.id,
      status: 'approved',
      payrollSynced,
      ...(payrollSyncSkippedReason ? { payrollSyncSkippedReason } : {}),
    };
  },
});

export const kpiCommissionReject = defineCommand({
  name: 'hr.payroll.kpi.reject',
  input: zHrKpiCommissionDecide,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { entryId: string }) => ({ type: 'hr.kpi_commission_entry', id: input.entryId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'kpi_commission_entry', [
      'status',
      'reviewed_by',
      'reviewed_at',
      'decision_note',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrKpiCommissionActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_hr.kpi_commission_entry')
      .select(['id', 'legal_entity_id', 'employee_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.entryId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw kpiNotFound();
    await lockEmployeeErasure(ctx.trx, ctx.orgId, existing.employee_id);
    await resolveScopedEntity(ctx, existing.legal_entity_id);
    if (existing.status !== 'draft') {
      throw kpiInvalidState('Chỉ từ chối được khoản thưởng KPI hoặc hoa hồng đang ở trạng thái nháp');
    }

    const updated = await ctx.trx
      .updateTable('ludy_hr.kpi_commission_entry')
      .set({
        status: 'rejected',
        reviewed_by: callerUserId,
        reviewed_at: ctx.now,
        ...(input.note !== undefined ? { decision_note: input.note.replace(/\u2014/g, '-') } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.entryId)
      .where('status', '=', 'draft')
      .returning('id')
      .executeTakeFirst();
    if (!updated) throw kpiInvalidState('Trạng thái khoản thưởng KPI/hoa hồng đã thay đổi, vui lòng thử lại');

    ctx.audit({ entryId: existing.id, employeeId: existing.employee_id, status: 'rejected' });
    return { entryId: existing.id, status: 'rejected' };
  },
});

export const kpiCommissionCancel = defineCommand({
  name: 'hr.payroll.kpi.cancel',
  input: zHrKpiCommissionRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { entryId: string }) => ({ type: 'hr.kpi_commission_entry', id: input.entryId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'kpi_commission_entry', ['status', 'updated_at'])],
  handler: async (ctx, input): Promise<HrKpiCommissionActionResult> => {
    userOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_hr.kpi_commission_entry')
      .select(['id', 'legal_entity_id', 'employee_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.entryId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw kpiNotFound();
    await lockEmployeeErasure(ctx.trx, ctx.orgId, existing.employee_id);
    await resolveScopedEntity(ctx, existing.legal_entity_id);
    if (existing.status !== 'draft') {
      throw kpiInvalidState('Chỉ hủy được khoản thưởng KPI hoặc hoa hồng đang ở trạng thái nháp');
    }

    const updated = await ctx.trx
      .updateTable('ludy_hr.kpi_commission_entry')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.entryId)
      .where('status', '=', 'draft')
      .returning('id')
      .executeTakeFirst();
    if (!updated) throw kpiInvalidState('Trạng thái khoản thưởng KPI/hoa hồng đã thay đổi, vui lòng thử lại');

    ctx.audit({ entryId: existing.id, employeeId: existing.employee_id, status: 'cancelled' });
    return { entryId: existing.id, status: 'cancelled' };
  },
});

// ---------------------------------------------------------------------------------------------------------------------
// 3. Interactive `decimal.js` Salary Raise Simulator & Human-Approved Apply + Ly Impact Summary
// ---------------------------------------------------------------------------------------------------------------------

export interface HrRaiseImpactSource {
  legalEntityId: string;
  month: string;
  lang: 'vi' | 'en';
  totals: HrRaiseSimulateResult['totals'];
  allowanceCapExceededCount: number;
  departments: Array<{
    departmentKey: string;
    departmentName: string;
    employeeCount: number;
    raisedCount: number;
    deltaBaseWage: string;
    deltaEmployerCost: string;
    annualizedDeltaEmployerCost: string;
  }>;
  forbiddenTerms: string[];
}

async function computeRaiseSimulation(
  ctx: QueryContext,
  rawInput: HrRaiseSimulateAsk,
  options: { includeForbiddenTerms?: boolean; lang?: 'vi' | 'en' } = {},
): Promise<{
  simulation: HrRaiseSimulateResult;
  allowanceCapExceededCount: number;
  departments: HrRaiseImpactSource['departments'];
  forbiddenTerms: string[];
}> {
  const parsed = zHrRaiseSimulateAsk.parse(rawInput);
  const entity = await resolveScopedEntity(ctx, parsed.legalEntityId);
  const month = parsed.month ?? vietnamDay(new Date()).slice(0, 7);
  const workingDays = parsed.workingDays ?? HR_DEFAULT_WORKING_DAYS;
  const mStart = monthStart(month);
  const mEnd = monthEnd(month);
  const lang = options.lang ?? 'vi';
  const unassignedDeptLabel = lang === 'en' ? UNASSIGNED_DEPT_EN : UNASSIGNED_DEPT_VI;

  const departments = await ctx.trx
    .selectFrom('ludy_hr.department')
    .select(['id', 'name', 'archived_at'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity.id)
    .orderBy('name', 'asc')
    .execute();
  const deptNameById = new Map(departments.map((d) => [d.id, d.name]));
  if (parsed.departmentId !== undefined && !deptNameById.has(parsed.departmentId)) {
    throw new DomainError('HR_DEPARTMENT_NOT_FOUND', 404, 'Không tìm thấy phòng ban này');
  }

  let empQuery = ctx.trx
    .selectFrom('ludy_hr.payroll_employee')
    .select([
      'id',
      'display_name',
      'department_id',
      'status',
      'ended_on',
      'erased_at',
      'is_foreign',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity.id)
    .where('erased_at', 'is', null)
    .where('status', '=', 'active');
  if (parsed.departmentId !== undefined) {
    empQuery = empQuery.where('department_id', '=', parsed.departmentId);
  }
  const rawEmployees = await empQuery.orderBy('display_name', 'asc').orderBy('id', 'asc').limit(200).execute();
  const activeEmployees = rawEmployees.filter((e) => e.ended_on === null || iso(e.ended_on) >= mStart);

  const forbiddenTerms: string[] = [];
  if (options.includeForbiddenTerms) {
    if (entity.name.trim().length >= 2) forbiddenTerms.push(entity.name.trim());
  }

  if (activeEmployees.length === 0) {
    return {
      simulation: {
        legalEntityId: entity.id,
        month,
        workingDays,
        rows: [],
        totals: {
          employeeCount: 0,
          raisedCount: 0,
          currentBaseWage: '0',
          proposedBaseWage: '0',
          deltaBaseWage: '0',
          recurringAllowanceTotal: '0',
          recurringAllowanceExempt: '0',
          recurringAllowanceTaxable: '0',
          currentGross: '0',
          proposedGross: '0',
          deltaGross: '0',
          currentEmployerInsurance: '0',
          proposedEmployerInsurance: '0',
          deltaEmployerInsurance: '0',
          currentPit: '0',
          proposedPit: '0',
          deltaPit: '0',
          currentNet: '0',
          proposedNet: '0',
          deltaNet: '0',
          currentEmployerCost: '0',
          proposedEmployerCost: '0',
          deltaEmployerCost: '0',
          annualizedDeltaEmployerCost: '0',
        },
        rulesUsed: [],
      },
      allowanceCapExceededCount: 0,
      departments: [],
      forbiddenTerms,
    };
  }

  const empIds = activeEmployees.map((e) => e.id);
  const employments = await ctx.trx
    .selectFrom('ludy_hr.payroll_employment')
    .select([
      'id',
      'employee_id',
      'effective_from',
      'contract_type',
      'region',
      'base_wage',
      'pay_basis',
      'hourly_rate',
      'piece_rate',
      'tax_resident',
      'term_months',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('employee_id', 'in', empIds)
    .orderBy('effective_from', 'asc')
    .execute();

  const dependents = await ctx.trx
    .selectFrom('ludy_hr.payroll_dependent')
    .select(['employee_id', 'registered_on', 'ended_on'])
    .where('org_id', '=', ctx.orgId)
    .where('employee_id', 'in', empIds)
    .execute();

  const allowanceRows = await ctx.trx
    .selectFrom('ludy_hr.recurring_allowance')
    .select([
      'employee_id',
      'code',
      'label',
      'amount',
      'tax_exempt_amount',
      'calc_basis',
      'prorate_cap_days',
      'named_in_contract',
      'effective_from',
      'effective_to',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity.id)
    .where('employee_id', 'in', empIds)
    .where('active', '=', true)
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();

  const overrideMap = new Map<string, { mode: HrRaiseMode; value: string }>();
  for (const ov of parsed.overrides ?? []) {
    overrideMap.set(ov.employeeId, { mode: ov.mode, value: ov.value });
  }

  let allowanceCapExceededCount = 0;
  const allowancesByEmp = new Map<
    string,
    {
      items: HrPayrollInputs['allowances'];
      total: InstanceType<typeof Decimal>;
      exempt: InstanceType<typeof Decimal>;
      taxable: InstanceType<typeof Decimal>;
    }
  >();

  for (const row of allowanceRows) {
    if (row.effective_from !== null && iso(row.effective_from) > mEnd) continue;
    if (row.effective_to !== null && iso(row.effective_to) < mStart) continue;
    const capInfo = resolveRecurringAllowanceCap(row.code, month, PAYROLL_RULES);
    const entry = allowancesByEmp.get(row.employee_id) ?? {
      items: [],
      total: money(0),
      exempt: money(0),
      taxable: money(0),
    };
    if (row.calc_basis === 'per_worked_day') {
      const calc = calculatePerWorkedDayAllowance({
        code: row.code,
        dailyRate: row.amount,
        dailyTaxExemptRate: row.tax_exempt_amount,
        workedDays: workingDays,
        prorateCapDays: row.prorate_cap_days,
        month,
      });
      if (calc.capExceeded) {
        allowanceCapExceededCount += 1;
      }
      entry.total = entry.total.plus(calc.amount);
      entry.exempt = entry.exempt.plus(calc.taxExemptAmount);
      entry.taxable = entry.taxable.plus(calc.taxableAmount);
      if (entry.items.length < 20) {
        entry.items.push({
          label: row.label,
          amount: calc.amount,
          type: row.code === 'lunch' ? 'meal_cash' : 'other',
          namedInContract: row.named_in_contract,
          code: row.code,
          exemptAmount: calc.taxExemptAmount,
          calcBasis: 'per_worked_day',
          prorateWithBase: false,
        });
      }
      allowancesByEmp.set(row.employee_id, entry);
      continue;
    }
    if (money(row.tax_exempt_amount).greaterThan(capInfo.cap)) {
      allowanceCapExceededCount += 1;
    }
    const amtDec = money(row.amount).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
    const exDec = money(row.tax_exempt_amount).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
    const clampedEx = exDec.lessThanOrEqualTo(amtDec) ? exDec : amtDec;
    entry.total = entry.total.plus(amtDec);
    entry.exempt = entry.exempt.plus(clampedEx);
    entry.taxable = entry.taxable.plus(amtDec.minus(clampedEx));
    if (entry.items.length < 20) {
      entry.items.push({
        label: row.label,
        amount: normalizeStage8cInputMoney(row.amount),
        type: row.code === 'lunch' ? 'meal_cash' : 'other',
        namedInContract: row.named_in_contract,
        code: row.code,
        exemptAmount: normalizeStage8cInputMoney(row.tax_exempt_amount),
      });
    }
    allowancesByEmp.set(row.employee_id, entry);
  }

  const rows: HrRaiseSimulateRow[] = [];
  const calculationsForRules: Array<{ rulesUsed: ReturnType<typeof calculatePayroll>['rulesUsed'] }> = [];

  for (const emp of activeEmployees) {
    if (options.includeForbiddenTerms) {
      if (emp.display_name !== HR_ERASED_NAME && emp.display_name.trim().length >= 2) {
        forbiddenTerms.push(emp.display_name.trim());
      }
      forbiddenTerms.push(emp.id);
    }
    const empTerms = employments.filter((t) => t.employee_id === emp.id);
    const inForce = termsInForceForMonth(empTerms, month);
    const latestTerm = empTerms[empTerms.length - 1];
    if (!inForce || !latestTerm) continue;

    const depCount = dependents.filter(
      (d) =>
        d.employee_id === emp.id &&
        iso(d.registered_on) <= mEnd &&
        (d.ended_on === null || iso(d.ended_on) >= mStart),
    ).length;

    const override = overrideMap.get(emp.id);
    const appliedMode: HrRaiseMode = override?.mode ?? parsed.defaultMode;
    const appliedValue = override?.value ?? parsed.defaultValue;

    const payBasis = inForce.pay_basis ?? 'monthly';
    const currentBaseDec = money(inForce.base_wage).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
    const proposedBaseDec =
      appliedMode === 'percent'
        ? currentBaseDec
            .times(money('100').plus(appliedValue))
            .dividedBy('100')
            .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
        : currentBaseDec.plus(appliedValue).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
    const deltaBaseDec = proposedBaseDec.minus(currentBaseDec);
    const deltaBasePercent = currentBaseDec.greaterThan(0)
      ? deltaBaseDec.times('100').dividedBy(currentBaseDec).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2)
      : '0.00';

    const scaleRate = (rateRaw: string | null): string | undefined => {
      if (rateRaw === null) return undefined;
      const rDec = money(rateRaw);
      if (appliedMode === 'percent') {
        return rDec
          .times(money('100').plus(appliedValue))
          .dividedBy('100')
          .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
          .toFixed();
      }
      if (currentBaseDec.greaterThan(0)) {
        return rDec
          .times(proposedBaseDec)
          .dividedBy(currentBaseDec)
          .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
          .toFixed();
      }
      return rDec.plus(appliedValue).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed();
    };

    const allowInfo = allowancesByEmp.get(emp.id) ?? {
      items: [],
      total: money(0),
      exempt: money(0),
      taxable: money(0),
    };

    const buildEmployment = (baseWageStr: string, scaled: boolean): PayrollEmployment => ({
      region: inForce.region,
      contract: inForce.contract_type,
      contractTermMonths:
        inForce.contract_type === 'fixed_term' ? (inForce.term_months ?? 12) : inForce.term_months,
      resident: inForce.tax_resident ?? true,
      isForeign: Boolean(emp.is_foreign),
      insured: inForce.contract_type !== 'none',
      payBasis,
      baseWage: baseWageStr,
      ...(inForce.hourly_rate !== null
        ? { hourlyRate: scaled ? (scaleRate(inForce.hourly_rate) ?? inForce.hourly_rate) : inForce.hourly_rate }
        : {}),
      ...(inForce.piece_rate !== null
        ? { pieceRate: scaled ? (scaleRate(inForce.piece_rate) ?? inForce.piece_rate) : inForce.piece_rate }
        : {}),
      allowances: allowInfo.items.map((a) => ({
        label: a.label,
        amount: a.amount,
        type: a.type,
        namedInContract: a.namedInContract,
        ...(a.code !== undefined ? { code: a.code } : {}),
        ...(a.exemptAmount !== undefined ? { exemptAmount: a.exemptAmount } : {}),
        ...(a.prorateWithBase !== undefined
          ? { prorateWithBase: a.prorateWithBase }
          : a.calcBasis === 'per_worked_day'
            ? { prorateWithBase: false }
            : {}),
      })),
      otherRegularPay: '0',
      commitment: false,
    });

    const monthInputs: PayrollMonthInputs = {
      month,
      standardWorkingDays: workingDays,
      unpaidLeaveDays: '0',
      sicknessBhxhDays: '0',
      maternityBhxhDays: '0',
      ...(payBasis === 'hourly' ? { workedHours: toMoney(money(workingDays).times('8')) } : {}),
      ...(payBasis === 'piece_rate' ? { pieceCount: '100' } : {}),
      daysNotEmployed: '0',
      overtime: [],
      nightHours: '0',
      bonus: '0',
      dependents: Array.from({ length: depCount }, () => ({ ownMonthlyIncome: '0' })),
      voluntaryPension: '0',
      deductions: [],
      withholdingRequested: false,
    };

    try {
      const currentCalc = calculatePayroll(buildEmployment(toMoney(currentBaseDec), false), monthInputs, PAYROLL_RULES);
      const proposedCalc = calculatePayroll(
        buildEmployment(toMoney(proposedBaseDec), true),
        monthInputs,
        PAYROLL_RULES,
      );
      calculationsForRules.push({ rulesUsed: currentCalc.rulesUsed }, { rulesUsed: proposedCalc.rulesUsed });

      const deltaGross = money(proposedCalc.gross).minus(currentCalc.gross);
      const deltaEmpIns = money(proposedCalc.employerInsurance).minus(currentCalc.employerInsurance);
      const deltaPit = money(proposedCalc.pit).minus(currentCalc.pit);
      const deltaNet = money(proposedCalc.net).minus(currentCalc.net);
      const deltaCost = money(proposedCalc.employerCost).minus(currentCalc.employerCost);
      const annualizedDeltaCost = deltaCost.times('12');

      const deptId = emp.department_id && deptNameById.has(emp.department_id) ? emp.department_id : null;
      rows.push({
        employeeId: emp.id,
        employeeName: emp.display_name,
        departmentId: deptId,
        departmentName: deptId ? (deptNameById.get(deptId) ?? null) : null,
        payBasis,
        appliedMode,
        appliedValue,
        currentBaseWage: toMoney(currentBaseDec),
        proposedBaseWage: toMoney(proposedBaseDec),
        deltaBaseWage: toMoney(deltaBaseDec),
        deltaBasePercent,
        recurringAllowanceTotal: toMoney(allowInfo.total),
        recurringAllowanceExempt: toMoney(allowInfo.exempt),
        recurringAllowanceTaxable: toMoney(allowInfo.taxable),
        currentGross: currentCalc.gross,
        proposedGross: proposedCalc.gross,
        deltaGross: toMoney(deltaGross),
        currentEmployerInsurance: currentCalc.employerInsurance,
        proposedEmployerInsurance: proposedCalc.employerInsurance,
        deltaEmployerInsurance: toMoney(deltaEmpIns),
        currentPit: currentCalc.pit,
        proposedPit: proposedCalc.pit,
        deltaPit: toMoney(deltaPit),
        currentNet: currentCalc.net,
        proposedNet: proposedCalc.net,
        deltaNet: toMoney(deltaNet),
        currentEmployerCost: currentCalc.employerCost,
        proposedEmployerCost: proposedCalc.employerCost,
        deltaEmployerCost: toMoney(deltaCost),
        annualizedDeltaEmployerCost: toMoney(annualizedDeltaCost),
        latestEffectiveFrom: iso(latestTerm.effective_from),
      });
    } catch (error) {
      if (!(error instanceof PayrollRefusedError)) throw error;
    }
  }

  const sumCol = (pick: (r: HrRaiseSimulateRow) => string): string => toMoney(sum(rows.map(pick)));
  const raisedCount = rows.filter((r) => money(r.deltaBaseWage).greaterThan(0)).length;

  const totals: HrRaiseSimulateResult['totals'] = {
    employeeCount: rows.length,
    raisedCount,
    currentBaseWage: sumCol((r) => r.currentBaseWage),
    proposedBaseWage: sumCol((r) => r.proposedBaseWage),
    deltaBaseWage: sumCol((r) => r.deltaBaseWage),
    recurringAllowanceTotal: sumCol((r) => r.recurringAllowanceTotal),
    recurringAllowanceExempt: sumCol((r) => r.recurringAllowanceExempt),
    recurringAllowanceTaxable: sumCol((r) => r.recurringAllowanceTaxable),
    currentGross: sumCol((r) => r.currentGross),
    proposedGross: sumCol((r) => r.proposedGross),
    deltaGross: sumCol((r) => r.deltaGross),
    currentEmployerInsurance: sumCol((r) => r.currentEmployerInsurance),
    proposedEmployerInsurance: sumCol((r) => r.proposedEmployerInsurance),
    deltaEmployerInsurance: sumCol((r) => r.deltaEmployerInsurance),
    currentPit: sumCol((r) => r.currentPit),
    proposedPit: sumCol((r) => r.proposedPit),
    deltaPit: sumCol((r) => r.deltaPit),
    currentNet: sumCol((r) => r.currentNet),
    proposedNet: sumCol((r) => r.proposedNet),
    deltaNet: sumCol((r) => r.deltaNet),
    currentEmployerCost: sumCol((r) => r.currentEmployerCost),
    proposedEmployerCost: sumCol((r) => r.proposedEmployerCost),
    deltaEmployerCost: sumCol((r) => r.deltaEmployerCost),
    annualizedDeltaEmployerCost: sumCol((r) => r.annualizedDeltaEmployerCost),
  };

  const deptMap = new Map<
    string,
    {
      departmentKey: string;
      departmentName: string;
      employeeCount: number;
      raisedCount: number;
      deltaBase: InstanceType<typeof Decimal>;
      deltaCost: InstanceType<typeof Decimal>;
      annualDeltaCost: InstanceType<typeof Decimal>;
    }
  >();

  for (const r of rows) {
    const key = r.departmentId ?? UNASSIGNED_DEPT_KEY;
    const name = r.departmentName ?? unassignedDeptLabel;
    const acc = deptMap.get(key) ?? {
      departmentKey: key,
      departmentName: name,
      employeeCount: 0,
      raisedCount: 0,
      deltaBase: money(0),
      deltaCost: money(0),
      annualDeltaCost: money(0),
    };
    acc.employeeCount += 1;
    if (money(r.deltaBaseWage).greaterThan(0)) acc.raisedCount += 1;
    acc.deltaBase = acc.deltaBase.plus(r.deltaBaseWage);
    acc.deltaCost = acc.deltaCost.plus(r.deltaEmployerCost);
    acc.annualDeltaCost = acc.annualDeltaCost.plus(r.annualizedDeltaEmployerCost);
    deptMap.set(key, acc);
  }

  const deptSummaries: HrRaiseImpactSource['departments'] = [...deptMap.values()].map((d) => ({
    departmentKey: d.departmentKey,
    departmentName: d.departmentName,
    employeeCount: d.employeeCount,
    raisedCount: d.raisedCount,
    deltaBaseWage: toMoney(d.deltaBase),
    deltaEmployerCost: toMoney(d.deltaCost),
    annualizedDeltaEmployerCost: toMoney(d.annualDeltaCost),
  }));

  const rulesSummary = listRulesUsed(calculationsForRules, PAYROLL_RULES);

  return {
    simulation: {
      legalEntityId: entity.id,
      month,
      workingDays,
      rows,
      totals,
      rulesUsed: rulesSummary.used.map((r) => ({
        id: r.id,
        kind: r.kind,
        key: r.key,
        effectiveFrom: r.effectiveFrom,
        status: r.status,
      })),
    },
    allowanceCapExceededCount,
    departments: deptSummaries,
    forbiddenTerms,
  };
}

export const raiseSimulateQuery = defineQuery({
  name: 'hr.payroll.raise.simulate',
  input: zHrRaiseSimulateAsk,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrRaiseSimulateResult> => {
    userOf(ctx.actor);
    const { simulation } = await computeRaiseSimulation(ctx, input, { includeForbiddenTerms: false });
    return simulation;
  },
});

export const raiseImpactReadQuery = defineQuery({
  name: 'hr.payroll.raise.impact_read',
  input: zHrRaiseImpactAsk,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input: HrRaiseImpactAsk): Promise<HrRaiseImpactSource> => {
    userOf(ctx.actor);
    const parsed = zHrRaiseImpactAsk.parse(input);
    const { simulation, allowanceCapExceededCount, departments, forbiddenTerms } = await computeRaiseSimulation(
      ctx,
      {
        legalEntityId: parsed.legalEntityId,
        departmentId: parsed.departmentId,
        month: parsed.month,
        workingDays: parsed.workingDays,
        defaultMode: parsed.defaultMode,
        defaultValue: parsed.defaultValue,
        overrides: parsed.overrides,
      },
      { includeForbiddenTerms: true, lang: parsed.lang },
    );
    return {
      legalEntityId: simulation.legalEntityId,
      month: simulation.month,
      lang: parsed.lang,
      totals: simulation.totals,
      allowanceCapExceededCount,
      departments,
      forbiddenTerms,
    };
  },
});

export const raiseAiStatusQuery = defineQuery({
  name: 'hr.payroll.raise.ai_status',
  input: zHrRaiseAiStatusAsk,
  access: MANAGERS,
  handler: async (ctx): Promise<{ aiStopped: boolean }> => {
    userOf(ctx.actor);
    const { rows } = await sql<{ ai_stopped: boolean }>`
      SELECT
        (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
             WHERE k.org_id = ${ctx.orgId}::uuid
               AND k.released_at IS NULL
               AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'hr'))
          )
        ) AS ai_stopped
    `.execute(ctx.trx);
    return { aiStopped: rows[0]?.ai_stopped === true };
  },
});

export const raiseImpactAuditCommand = defineCommand({
  name: 'hr.payroll.raise.impact_audit',
  input: zHrRaiseImpactAudit,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  target: (input: HrRaiseImpactAudit) => ({ type: 'hr.payroll_run', id: input.legalEntityId }),
  writes: [],
  handler: async (ctx, input: HrRaiseImpactAudit): Promise<{ ok: true }> => {
    userOf(ctx.actor);
    const parsed = zHrRaiseImpactAudit.parse(input);
    await resolveScopedEntity(ctx, parsed.legalEntityId);
    ctx.audit({
      legalEntityId: parsed.legalEntityId,
      month: parsed.month,
      aiReason: parsed.aiReason,
    });
    return { ok: true };
  },
});

export const raiseApplyCommand = defineCommand({
  name: 'hr.payroll.raise.apply',
  input: zHrRaiseApplyInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { employeeId: string }) => ({ type: 'hr.payroll_employee', id: input.employeeId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employment', EMPLOYMENT_COLUMNS),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employee', ['advance_terms_snapshot']),
  ],
  handler: async (ctx, input: HrRaiseApplyInput): Promise<HrWritten> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, input.employeeId);
    const employee = await loadEmployee(ctx, input.employeeId);
    requireActive(employee);
    await resolveScopedEntity(ctx, employee.legal_entity_id);
    await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, employee.legal_entity_id, input.effectiveFrom.slice(0, 7));

    const selfApproved = await assertStage6bNotSelfApprover(
      ctx.trx,
      ctx.orgId,
      callerUserId,
      role,
      employee.id,
      null,
      true,
    );

    const newest = await ctx.trx
      .selectFrom('ludy_hr.payroll_employment')
      .select([
        'id',
        'effective_from',
        'contract_type',
        'contract_form',
        'term_months',
        'contract_end_on',
        'fixed_term_sequence',
        'region',
        'base_wage',
        'pay_function',
        'pay_basis',
        'hourly_rate',
        'piece_rate',
        'scheduled_hours_per_day',
        'tax_resident',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', employee.id)
      .orderBy('effective_from', 'desc')
      .limit(1)
      .executeTakeFirst();

    if (!newest) {
      throw new DomainError(
        'HR_EMPLOYMENT_NOT_FOUND',
        404,
        'Nhân viên chưa có hợp đồng lao động gốc để áp dụng điều chỉnh lương',
      );
    }
    if (input.effectiveFrom <= iso(newest.effective_from)) {
      throw new DomainError(
        'HR_EMPLOYMENT_NOT_NEWER',
        422,
        'Ngày hiệu lực mức lương mới phải sau ngày hiệu lực của dòng hợp đồng gần nhất',
      );
    }

    const nextBaseDec = money(input.newBaseWage).toDecimalPlaces(2);
    const minWageRule = ruleInForce(PAYROLL_RULES, 'minimum_wage', newest.region, input.effectiveFrom);
    if (minWageRule && newest.pay_basis === 'monthly' && nextBaseDec.lessThan(minWageRule.value.monthly)) {
      throw new DomainError(
        'HR_RAISE_BELOW_MINIMUM_WAGE',
        422,
        `Mức lương cơ bản mới thấp hơn lương tối thiểu vùng ${newest.region} (${minWageRule.value.monthly} đ/tháng)`,
      );
    }

    const oldBaseDec = money(newest.base_wage);
    const nextHourlyRate =
      newest.hourly_rate !== null && oldBaseDec.greaterThan(0)
        ? money(newest.hourly_rate)
            .times(nextBaseDec)
            .dividedBy(oldBaseDec)
            .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
            .toFixed()
        : newest.hourly_rate;
    const nextPieceRate =
      newest.piece_rate !== null && oldBaseDec.greaterThan(0)
        ? money(newest.piece_rate)
            .times(nextBaseDec)
            .dividedBy(oldBaseDec)
            .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
            .toFixed()
        : newest.piece_rate;

    const inserted = await ctx.trx
      .insertInto('ludy_hr.payroll_employment')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: employee.legal_entity_id,
        employee_id: employee.id,
        effective_from: input.effectiveFrom,
        contract_type: newest.contract_type,
        contract_form: newest.contract_form,
        term_months: newest.term_months,
        contract_end_on:
          newest.contract_end_on !== null && iso(newest.contract_end_on) > input.effectiveFrom
            ? iso(newest.contract_end_on)
            : null,
        fixed_term_sequence: newest.fixed_term_sequence,
        probation_role_tier: null,
        probation_end_on: null,
        probation_wage: null,
        region: newest.region,
        base_wage: nextBaseDec.toFixed(),
        pay_function: newest.pay_function,
        pay_basis: newest.pay_basis,
        hourly_rate: nextHourlyRate,
        piece_rate: nextPieceRate,
        scheduled_hours_per_day: newest.scheduled_hours_per_day,
        tax_resident: newest.tax_resident,
        created_by: callerUserId,
        created_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    ctx.audit({
      employeeId: employee.id,
      employmentId: inserted.id,
      effectiveFrom: input.effectiveFrom,
      selfApproved,
      baseWage: auditValue(EMPLOYMENT, 'base_wage', nextBaseDec.toFixed()),
      hourlyRate: auditValue(EMPLOYMENT, 'hourly_rate', nextHourlyRate),
      pieceRate: auditValue(EMPLOYMENT, 'piece_rate', nextPieceRate),
    });
    return { employeeId: employee.id, employmentId: inserted.id };
  },
});

// ---------------------------------------------------------------------------------------------------------------------
// 4. Self-service read-only compensation view (`/hr/my`)
// ---------------------------------------------------------------------------------------------------------------------

export const selfCompensationList = defineQuery({
  name: 'hr.self.compensation.list',
  input: zHrSelfCompensationAsk,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<HrSelfCompensationResult> => {
    const callerUserId = userOf(ctx.actor);
    const selfEmp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!selfEmp || selfEmp.erased_at !== null) {
      return { linked: false, allowances: [], approvedCommissions: [] };
    }

    const allowanceRows = await ctx.trx
      .selectFrom('ludy_hr.recurring_allowance')
      .select([
        'id',
        'code',
        'label',
        'amount',
        'tax_exempt_amount',
        'calc_basis',
        'prorate_cap_days',
        'named_in_contract',
        'active',
        'effective_from',
        'effective_to',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', selfEmp.id)
      .where('active', '=', true)
      .orderBy('created_at', 'asc')
      .limit(50)
      .execute();

    let kpiQuery = ctx.trx
      .selectFrom('ludy_hr.kpi_commission_entry')
      .select(['id', 'period_month', 'kind', 'amount', 'title', 'reviewed_at'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', selfEmp.id)
      .where('status', '=', 'approved');
    if (input.periodMonth !== undefined) {
      kpiQuery = kpiQuery.where('period_month', '=', input.periodMonth);
    }
    const kpiRows = await kpiQuery.orderBy('period_month', 'desc').orderBy('created_at', 'desc').limit(50).execute();

    return {
      linked: true,
      allowances: allowanceRows.map((row) => ({
        id: row.id,
        code: row.code,
        label: row.label,
        amount: normalizeStage8cInputMoney(row.amount),
        taxExemptAmount: normalizeStage8cInputMoney(row.tax_exempt_amount),
        taxableAmount: normalizeStage8cInputMoney(money(row.amount).minus(row.tax_exempt_amount).toFixed()),
        calcBasis: row.calc_basis,
        prorateCapDays: row.prorate_cap_days === null ? null : normalizeStage8cInputMoney(row.prorate_cap_days),
        namedInContract: row.named_in_contract,
        active: row.active,
        effectiveFrom: row.effective_from === null ? null : iso(row.effective_from),
        effectiveTo: row.effective_to === null ? null : iso(row.effective_to),
      })),
      approvedCommissions: kpiRows.map((row) => ({
        id: row.id,
        periodMonth: row.period_month,
        kind: row.kind,
        amount: normalizeStage8cInputMoney(row.amount),
        title: row.title,
        reviewedAt: isoTimestamp(row.reviewed_at),
      })),
    };
  },
});

export const hrStage8cCommands = [
  recurringAllowanceCreate,
  recurringAllowanceUpdate,
  recurringAllowanceDeactivate,
  kpiCommissionCreate,
  kpiCommissionUpdate,
  kpiCommissionApprove,
  kpiCommissionReject,
  kpiCommissionCancel,
  raiseApplyCommand,
  raiseImpactAuditCommand,
];

export const hrStage8cQueries = [
  recurringAllowanceList,
  kpiCommissionList,
  raiseSimulateQuery,
  raiseImpactReadQuery,
  raiseAiStatusQuery,
  selfCompensationList,
];
