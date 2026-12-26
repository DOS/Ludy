// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 40 S40-1 (#11624, docs/plan/payroll.md section 42):
// Global Mode voluntary payroll deduction rules (`ludy_hr.global_deduction_rule`) CRUD.
// Strictly owner/admin-only (`MANAGERS` + `hr.payroll.run`), currency auto-inherited from
// `ludy_kernel.tenant.base_currency`, zero raw money amounts or PII in `ctx.audit`.
import { sql } from 'kysely';
import {
  tableWrite,
  zHrGlobalDeductionRuleArchive,
  zHrGlobalDeductionRuleList,
  zHrGlobalDeductionRuleUpsert,
  type HrGlobalDeductionCalcModeValue,
  type HrGlobalDeductionRuleActionResult,
  type HrGlobalDeductionRuleArchive,
  type HrGlobalDeductionRuleKindValue,
  type HrGlobalDeductionRuleList,
  type HrGlobalDeductionRuleListResult,
  type HrGlobalDeductionRuleUpsert,
  type HrGlobalDeductionRuleView,
  type LocalizationPack,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import {
  formatPayrollAmount,
  money,
  payrollCurrencyMinorUnits,
  type GlobalDeductionRuleInput,
} from '@ludy/l10n-vn';
import { assertLegalEntityAllowed, lockEmployeeErasure, MANAGERS, resolveEntity, userOf } from './employees.ts';
import { hrManifest } from './manifest.ts';

type Trx = QueryContext['trx'];

const RULE_LIST_LIMIT = 500;
const RULE_LOAD_LIMIT = 2000;

const ruleNotFound = () =>
  new DomainError('HR_GLOBAL_DEDUCTION_RULE_NOT_FOUND', 404, 'Không tìm thấy quy tắc khấu trừ này');
const ruleDuplicate = () =>
  new DomainError(
    'HR_GLOBAL_DEDUCTION_RULE_DUPLICATE',
    409,
    'Đã có quy tắc khấu trừ đang hoạt động với cùng mã và phạm vi áp dụng',
  );
const ruleEmployeeInvalid = () =>
  new DomainError(
    'HR_GLOBAL_DEDUCTION_EMPLOYEE_INVALID',
    422,
    'Nhân viên không tồn tại, đã xóa dữ liệu hoặc không thuộc pháp nhân này',
  );
const ruleAmountPrecision = (currency: string, minorUnits: number) =>
  new DomainError(
    'HR_GLOBAL_DEDUCTION_AMOUNT_PRECISION',
    422,
    `Số tiền cố định vượt quá ${minorUnits} chữ số thập phân của tiền tệ ${currency}`,
  );

function isUniqueViolation(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === '23505');
}

function toIso(d: Date | string): string {
  return d instanceof Date ? d.toISOString() : new Date(d).toISOString();
}

function normalizeRatePct(raw: string): string {
  const dec = money(raw);
  const fixed = dec.toDecimalPlaces(4).toFixed(4);
  const trimmed = fixed.replace(/\.?0+$/, '');
  return trimmed === '' || trimmed === '-0' ? '0' : trimmed;
}

interface RawGlobalDeductionRuleRow {
  id: string;
  legal_entity_id: string;
  code: string;
  label: string;
  kind: string;
  calc_mode: string;
  flat_amount: string | null;
  rate_pct: string | null;
  currency: string;
  applies_to_all: boolean;
  employee_id: string | null;
  active: boolean;
  note: string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function toActionResult(row: RawGlobalDeductionRuleRow): HrGlobalDeductionRuleActionResult {
  return {
    ruleId: row.id,
    legalEntityId: row.legal_entity_id,
    code: row.code,
    kind: row.kind as HrGlobalDeductionRuleKindValue,
    calcMode: row.calc_mode as HrGlobalDeductionCalcModeValue,
    currency: row.currency,
    appliesToAll: row.applies_to_all,
    employeeId: row.employee_id,
    active: row.active,
    updatedAt: toIso(row.updated_at),
  };
}

function toRuleView(
  row: RawGlobalDeductionRuleRow,
  employeeNameById: ReadonlyMap<string, string>,
): HrGlobalDeductionRuleView {
  const minorUnits = payrollCurrencyMinorUnits(row.currency);
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    code: row.code,
    label: row.label,
    kind: row.kind as HrGlobalDeductionRuleKindValue,
    calcMode: row.calc_mode as HrGlobalDeductionCalcModeValue,
    flatAmount: row.flat_amount !== null ? formatPayrollAmount(money(row.flat_amount), minorUnits) : null,
    ratePct: row.rate_pct !== null ? normalizeRatePct(row.rate_pct) : null,
    currency: row.currency,
    appliesToAll: row.applies_to_all,
    employeeId: row.employee_id,
    employeeName: row.employee_id ? (employeeNameById.get(row.employee_id) ?? null) : null,
    active: row.active,
    note: row.note,
    createdBy: row.created_by,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

async function readOrgLocaleAndCurrency(
  trx: Trx,
  orgId: string,
): Promise<{ baseCurrency: string; localizationPack: LocalizationPack }> {
  const tenant = await trx
    .selectFrom('ludy_kernel.tenant')
    .select(['base_currency', 'localization_pack'])
    .where('org_id', '=', orgId)
    .executeTakeFirstOrThrow();
  return {
    baseCurrency: tenant.base_currency,
    localizationPack: tenant.localization_pack,
  };
}

async function loadEmployeeNames(
  trx: Trx,
  orgId: string,
  employeeIds: readonly (string | null)[],
): Promise<Map<string, string>> {
  const ids = [...new Set(employeeIds.filter((id): id is string => id !== null))];
  const map = new Map<string, string>();
  if (ids.length === 0) return map;
  const rows = await trx
    .selectFrom('ludy_hr.payroll_employee')
    .select(['id', 'display_name'])
    .where('org_id', '=', orgId)
    .where('id', 'in', ids)
    .execute();
  for (const r of rows) {
    map.set(r.id, r.display_name);
  }
  return map;
}

/**
 * Loads active Global Mode deduction rules for a legal entity (org-wide + optional employee-scoped
 * subset), ordered deterministically by `applies_to_all DESC, lower(code) ASC, id ASC`.
 * Refuses to silently truncate if the active rule set exceeds `RULE_LOAD_LIMIT`.
 */
export async function loadActiveGlobalDeductionRules(
  trx: Trx,
  orgId: string,
  legalEntityId: string,
  employeeIds?: readonly string[],
): Promise<Array<GlobalDeductionRuleInput & { appliesToAll: boolean; employeeId: string | null }>> {
  const uniqueEmployeeIds = employeeIds ? [...new Set(employeeIds)] : undefined;
  let query = trx
    .selectFrom('ludy_hr.global_deduction_rule')
    .select([
      'id',
      'code',
      'label',
      'kind',
      'calc_mode',
      'flat_amount',
      'rate_pct',
      'currency',
      'applies_to_all',
      'employee_id',
      'active',
    ])
    .where('org_id', '=', orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('active', '=', true);

  if (uniqueEmployeeIds !== undefined) {
    if (uniqueEmployeeIds.length === 0) {
      query = query.where('applies_to_all', '=', true);
    } else {
      query = query.where((eb) =>
        eb.or([eb('applies_to_all', '=', true), eb('employee_id', 'in', uniqueEmployeeIds)]),
      );
    }
  }

  const rows = await query
    .orderBy('applies_to_all', 'desc')
    .orderBy(sql`pg_catalog.lower(code)`, 'asc')
    .orderBy('id', 'asc')
    .limit(RULE_LOAD_LIMIT + 1)
    .execute();

  if (rows.length > RULE_LOAD_LIMIT) {
    throw new DomainError(
      'HR_GLOBAL_DEDUCTION_RULE_LIMIT_EXCEEDED',
      422,
      `Số quy tắc khấu trừ đang hoạt động vượt giới hạn tối đa ${RULE_LOAD_LIMIT} cho một kỳ lương`,
    );
  }

  return rows.map((r) => ({
    id: r.id,
    code: r.code,
    label: r.label,
    kind: r.kind,
    calcMode: r.calc_mode,
    flatAmount: r.flat_amount,
    ratePct: r.rate_pct,
    currency: r.currency,
    active: r.active,
    appliesToAll: r.applies_to_all,
    employeeId: r.employee_id,
  }));
}

export const hrGlobalDeductionRuleList = defineQuery({
  name: 'hr.globalDeduction.rule.list',
  input: zHrGlobalDeductionRuleList,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input: HrGlobalDeductionRuleList): Promise<HrGlobalDeductionRuleListResult> => {
    const parsed = zHrGlobalDeductionRuleList.parse(input);
    userOf(ctx.actor);
    if (parsed.legalEntityId) {
      await assertLegalEntityAllowed(ctx, parsed.legalEntityId);
    }
    const [legalEntityId, locale] = await Promise.all([
      resolveEntity(ctx, parsed.legalEntityId),
      readOrgLocaleAndCurrency(ctx.trx, ctx.orgId),
    ]);
    await assertLegalEntityAllowed(ctx, legalEntityId);

    let q = ctx.trx
      .selectFrom('ludy_hr.global_deduction_rule')
      .select([
        'id',
        'legal_entity_id',
        'code',
        'label',
        'kind',
        'calc_mode',
        'flat_amount',
        'rate_pct',
        'currency',
        'applies_to_all',
        'employee_id',
        'active',
        'note',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId);

    if (!parsed.includeInactive) {
      q = q.where('active', '=', true);
    }
    if (parsed.kind) {
      q = q.where('kind', '=', parsed.kind);
    }
    if (parsed.employeeId) {
      q = q.where((eb) => eb.or([eb('applies_to_all', '=', true), eb('employee_id', '=', parsed.employeeId!)]));
    }

    const rows = await q
      .orderBy('active', 'desc')
      .orderBy('applies_to_all', 'desc')
      .orderBy(sql`pg_catalog.lower(code)`, 'asc')
      .orderBy('id', 'asc')
      .limit(RULE_LIST_LIMIT + 1)
      .execute();

    const truncated = rows.length > RULE_LIST_LIMIT;
    const pageRows = truncated ? rows.slice(0, RULE_LIST_LIMIT) : rows;

    const empNames = await loadEmployeeNames(
      ctx.trx,
      ctx.orgId,
      pageRows.map((r) => r.employee_id),
    );

    return {
      legalEntityId,
      currency: locale.baseCurrency,
      localizationPack: locale.localizationPack,
      rules: pageRows.map((r) => toRuleView(r, empNames)),
      truncated,
    };
  },
});

export const hrGlobalDeductionRuleUpsert = defineCommand({
  name: 'hr.globalDeduction.rule.upsert',
  input: zHrGlobalDeductionRuleUpsert,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: HrGlobalDeductionRuleUpsert) =>
    input.id
      ? { type: 'hr.global_deduction_rule', id: input.id }
      : input.legalEntityId
        ? { type: 'kernel.legal_entity', id: input.legalEntityId }
        : null,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'global_deduction_rule', [
      'org_id',
      'legal_entity_id',
      'code',
      'label',
      'kind',
      'calc_mode',
      'flat_amount',
      'rate_pct',
      'currency',
      'applies_to_all',
      'employee_id',
      'active',
      'note',
      'created_by',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrGlobalDeductionRuleUpsert): Promise<HrGlobalDeductionRuleActionResult> => {
    const parsed = zHrGlobalDeductionRuleUpsert.parse(input);
    const uid = userOf(ctx.actor);

    const locale = await readOrgLocaleAndCurrency(ctx.trx, ctx.orgId);
    const appliesToAll = parsed.appliesToAll;
    const employeeId = appliesToAll ? null : (parsed.employeeId ?? null);

    // Serialize against concurrent `hr.payroll.employee.erase` BEFORE locking any rule row
    // so lock order matches `hr.payroll.employee.erase` (advisory employee erasure lock -> rule row).
    if (employeeId !== null) {
      await lockEmployeeErasure(ctx.trx, ctx.orgId, employeeId);
    }

    let legalEntityId: string;
    let existing: RawGlobalDeductionRuleRow | undefined;

    if (parsed.legalEntityId) {
      await assertLegalEntityAllowed(ctx, parsed.legalEntityId);
    }

    if (parsed.id) {
      existing = await ctx.trx
        .selectFrom('ludy_hr.global_deduction_rule')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', parsed.id)
        .forUpdate()
        .executeTakeFirst();
      if (!existing) throw ruleNotFound();
      if (parsed.legalEntityId && parsed.legalEntityId !== existing.legal_entity_id) {
        throw ruleNotFound();
      }
      legalEntityId = existing.legal_entity_id;
    } else {
      legalEntityId = await resolveEntity(ctx, parsed.legalEntityId);
    }
    await assertLegalEntityAllowed(ctx, legalEntityId);

    const effectiveCurrency = existing ? existing.currency : locale.baseCurrency;
    const minorUnits = payrollCurrencyMinorUnits(effectiveCurrency);

    let normalizedFlatAmount: string | null = null;
    let normalizedRatePct: string | null = null;
    if (parsed.calcMode === 'flat') {
      const flatDec = money(parsed.flatAmount!);
      if (flatDec.decimalPlaces() > minorUnits) {
        throw ruleAmountPrecision(effectiveCurrency, minorUnits);
      }
      normalizedFlatAmount = formatPayrollAmount(flatDec, minorUnits);
    } else {
      normalizedRatePct = normalizeRatePct(parsed.ratePct!);
    }

    if (employeeId !== null) {
      const emp = await ctx.trx
        .selectFrom('ludy_hr.payroll_employee')
        .select(['id', 'legal_entity_id', 'erased_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', employeeId)
        .executeTakeFirst();
      if (!emp || emp.legal_entity_id !== legalEntityId || emp.erased_at !== null) {
        throw ruleEmployeeInvalid();
      }
    }

    const trimmedCode = parsed.code.trim();
    const trimmedLabel = parsed.label.trim();
    const trimmedNote = parsed.note ? parsed.note.trim() : null;

    let dupQ = ctx.trx
      .selectFrom('ludy_hr.global_deduction_rule')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('active', '=', true)
      .where(sql<boolean>`pg_catalog.lower(code) = pg_catalog.lower(${trimmedCode})`);
    if (employeeId === null) {
      dupQ = dupQ.where('employee_id', 'is', null);
    } else {
      dupQ = dupQ.where('employee_id', '=', employeeId);
    }
    if (existing) {
      dupQ = dupQ.where('id', '!=', existing.id);
    }
    const conflict = await dupQ.executeTakeFirst();
    if (conflict) throw ruleDuplicate();

    let saved: RawGlobalDeductionRuleRow;
    try {
      if (existing) {
        saved = await ctx.trx
          .updateTable('ludy_hr.global_deduction_rule')
          .set({
            code: trimmedCode,
            label: trimmedLabel,
            kind: parsed.kind,
            calc_mode: parsed.calcMode,
            flat_amount: normalizedFlatAmount,
            rate_pct: normalizedRatePct,
            applies_to_all: appliesToAll,
            employee_id: employeeId,
            active: true,
            note: trimmedNote,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.id)
          .returningAll()
          .executeTakeFirstOrThrow();
      } else {
        saved = await ctx.trx
          .insertInto('ludy_hr.global_deduction_rule')
          .values({
            org_id: ctx.orgId,
            legal_entity_id: legalEntityId,
            code: trimmedCode,
            label: trimmedLabel,
            kind: parsed.kind,
            calc_mode: parsed.calcMode,
            flat_amount: normalizedFlatAmount,
            rate_pct: normalizedRatePct,
            currency: effectiveCurrency,
            applies_to_all: appliesToAll,
            employee_id: employeeId,
            active: true,
            note: trimmedNote,
            created_by: uid,
            updated_at: ctx.now,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
      }
    } catch (err) {
      if (isUniqueViolation(err)) throw ruleDuplicate();
      throw err;
    }

    // Zero raw monetary amounts, percentages, free-text notes, or employee PII in audit detail.
    ctx.audit({
      ruleId: saved.id,
      legalEntityId: saved.legal_entity_id,
      code: saved.code,
      kind: saved.kind,
      calcMode: saved.calc_mode,
      currency: saved.currency,
      appliesToAll: saved.applies_to_all,
      scopedToEmployee: saved.employee_id !== null,
      active: saved.active,
      action: existing ? 'updated' : 'created',
    });

    return toActionResult(saved);
  },
});

export const hrGlobalDeductionRuleArchive = defineCommand({
  name: 'hr.globalDeduction.rule.archive',
  input: zHrGlobalDeductionRuleArchive,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: HrGlobalDeductionRuleArchive) => ({ type: 'hr.global_deduction_rule', id: input.id }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'global_deduction_rule', ['active', 'updated_at'])],
  handler: async (ctx, input: HrGlobalDeductionRuleArchive): Promise<HrGlobalDeductionRuleActionResult> => {
    const parsed = zHrGlobalDeductionRuleArchive.parse(input);
    userOf(ctx.actor);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.global_deduction_rule')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw ruleNotFound();

    const saved = existing.active
      ? await ctx.trx
          .updateTable('ludy_hr.global_deduction_rule')
          .set({ active: false, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.id)
          .returningAll()
          .executeTakeFirstOrThrow()
      : existing;

    ctx.audit({
      ruleId: saved.id,
      legalEntityId: saved.legal_entity_id,
      code: saved.code,
      kind: saved.kind,
      calcMode: saved.calc_mode,
      currency: saved.currency,
      active: saved.active,
      action: 'archived',
    });

    return toActionResult(saved);
  },
});

export const hrGlobalDeductionRuleCommands = [hrGlobalDeductionRuleUpsert, hrGlobalDeductionRuleArchive];
export const hrGlobalDeductionRuleQueries = [hrGlobalDeductionRuleList];
