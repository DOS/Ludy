// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 26 (S26-1, #8608): BHXH/BHYT/BHTN/KPCD Fund-by-Fund Reconciliation (3383/3384/3385-3386/3382),
// C12 variance summary, D02-LT movement counts, and TK1-TS insurance-number readiness.
// Architecture & security invariants:
// - ZERO cross-module SQL: never queries finance SQL tables directly; reads books regime via
//   `ctx.query('finance.books.regime_state', ...)` and GL balances via `ctx.query('finance.ledger.period', ...)`.
// - Zero employee PII: never selects employee names, CCCD, tax codes, bank accounts, or unseals `insurance_number_sealed`
//   (uses boolean `insurance_number_sealed IS NOT NULL` SQL counts only).
// - All monetary arithmetic uses `decimal.js` (`money()`, `toMoney()`) from `@ludy/l10n-vn`, never JS numbers.
import { sql } from 'kysely';
import {
  HR_DECLARATION_MAX_PEOPLE,
  zHrPayrollBhxhReconcileAiAuditInput,
  zHrPayrollBhxhReconcileReadInput,
  type BooksRegimeState,
  type HrBhxhFundCode,
  type HrBhxhFundStatus,
  type HrPayrollBhxhReconcileAiAuditInput,
  type HrPayrollBhxhReconcileFundRow,
  type HrPayrollBhxhReconcileReadInput,
  type HrPayrollBhxhReconcileResult,
} from '@ludy/kernel-contract';
import {
  PAYROLL_POSTING_MAPS,
  money,
  toMoney,
  type DecimalValue,
  type PayrollRegime,
} from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import {
  buildD02LtListing,
  type DeclarationBreakdown,
  type DeclarationContractTerm,
  type DeclarationContractType,
  type DeclarationEmployer,
  type DeclarationLine,
  type DeclarationPerson,
} from './declarations.ts';
import { MANAGERS, assertLegalEntityAllowed, legalEntityScopeSql, userOf } from './employees.ts';
import { resolveScopedEntity } from './executive-dashboard.ts';
import { isoDate as iso, monthEnd, previousMonth } from './payroll-dates.ts';

const FROZEN_RUN_STATUSES = ['approved', 'paid', 'closed'] as const;
const FUNDS = ['retirement_death', 'sickness_maternity', 'work_accident', 'health', 'unemployment'] as const;

interface TrialBalanceRow {
  accountCode: string;
  accountName: string;
  parentCode: string | null;
  level: number;
  openingDebit: string;
  openingCredit: string;
  debit: string;
  credit: string;
  closingDebit: string;
  closingCredit: string;
}

interface LedgerPeriodReport {
  trialBalance: {
    rows: TrialBalanceRow[];
  };
}

interface StoredFund {
  fund: (typeof FUNDS)[number];
  employee: string;
  employer: string;
}

function safeMoney(raw: unknown): DecimalValue {
  if (raw === null || raw === undefined) return money(0);
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return money(0);
    try {
      return money(String(raw));
    } catch {
      return money(0);
    }
  }
  if (typeof raw === 'string') {
    if (raw.trim() === '') return money(0);
    try {
      return money(raw);
    } catch {
      return money(0);
    }
  }
  return money(0);
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}

function extractStoredFunds(breakdown: unknown): StoredFund[] | null {
  const obj = parseJsonObject(breakdown);
  const ins = parseJsonObject(obj?.insurance);
  const funds = ins?.funds;
  if (!Array.isArray(funds)) return null;
  const out: StoredFund[] = [];
  for (const item of funds) {
    const row = parseJsonObject(item);
    if (
      !row ||
      typeof row.fund !== 'string' ||
      !(FUNDS as readonly string[]).includes(row.fund) ||
      typeof row.employee !== 'string' ||
      typeof row.employer !== 'string'
    ) {
      return null;
    }
    out.push({
      fund: row.fund as StoredFund['fund'],
      employee: row.employee,
      employer: row.employer,
    });
  }
  return out;
}

function declarationBreakdownOf(raw: unknown, kind: string): DeclarationBreakdown | null {
  if (raw === null || raw === undefined || kind === 'adjustment') return null;
  const parsed = parseJsonObject(raw) as DeclarationBreakdown | null;
  if (!parsed?.insurance?.funds || !parsed?.tax) return null;
  return {
    insurance: {
      suspended: parsed.insurance.suspended,
      funds: parsed.insurance.funds.map((f) => ({
        fund: f.fund,
        wage: f.wage,
        employee: f.employee,
        employer: f.employer,
      })),
    },
    tax: parsed.tax,
  };
}

export function classifyBhxhFundStatus(args: {
  expectedTotal: DecimalValue;
  glOpeningCredit: DecimalValue;
  glCredit: DecimalValue;
  glDebit: DecimalValue;
}): HrBhxhFundStatus {
  const { expectedTotal, glOpeningCredit, glCredit, glDebit } = args;
  if (expectedTotal.isZero() && glCredit.isZero() && glDebit.isZero()) {
    return 'not_due';
  }
  if (expectedTotal.greaterThan(0) && glCredit.isZero()) {
    return glDebit.isZero() ? 'unposted' : 'mismatch';
  }
  if (expectedTotal.isZero() && glCredit.isZero() && glDebit.greaterThan(0)) {
    if (glDebit.greaterThan(glOpeningCredit)) return 'mismatch';
    return glDebit.greaterThanOrEqualTo(glOpeningCredit) ? 'matched' : 'partial_payment';
  }
  if (expectedTotal.isZero() && (!glCredit.isZero() || !glDebit.isZero())) {
    return 'mismatch';
  }
  if (!expectedTotal.minus(glCredit).isZero()) {
    return 'mismatch';
  }
  const maxAllowedDebit = expectedTotal.plus(glOpeningCredit);
  if (glDebit.greaterThan(maxAllowedDebit)) {
    return 'mismatch';
  }
  if (glDebit.greaterThanOrEqualTo(maxAllowedDebit)) {
    return 'matched';
  }
  return 'partial_payment';
}

export function computeBhxhFundUnpaidRemaining(
  expectedTotal: DecimalValue,
  glOpeningCredit: DecimalValue,
  glDebit: DecimalValue,
): DecimalValue {
  const paidThisMonth = glDebit.minus(glOpeningCredit);
  const rawUnpaid = expectedTotal.minus(paidThisMonth.isPositive() ? paidThisMonth : money(0));
  return rawUnpaid.isPositive() ? rawUnpaid : money(0);
}

async function queryLedgerSafely(
  ctx: QueryContext,
  period: string,
  legalEntityId: string,
): Promise<{ report: LedgerPeriodReport | null; warning: string | null }> {
  if (!ctx.installed('finance')) {
    return {
      report: null,
      warning: 'Mô-đun Kế toán chưa được cài đặt; không thể đối chiếu sổ cái TK 338.',
    };
  }
  try {
    const lookup = await ctx.query<LedgerPeriodReport>('finance.ledger.period', {
      period,
      legalEntityId,
    });
    if (lookup.status === 'not_installed') {
      return {
        report: null,
        warning: 'Mô-đun Kế toán chưa được bật cho tổ chức; chưa thể đối chiếu sổ cái TK 338.',
      };
    }
    return { report: lookup.value, warning: null };
  } catch (error) {
    if (
      error instanceof DomainError &&
      (error.code === 'MODULE_OFF' ||
        error.code === 'FINANCE_LEDGER_UNCONFIGURED' ||
        error.code === 'PERIOD_TOO_LARGE' ||
        error.code === 'NOT_FOUND')
    ) {
      return { report: null, warning: error.message };
    }
    throw error;
  }
}

async function resolveAccountingRegime(
  ctx: QueryContext,
  legalEntityId: string,
  month: string,
  monthLedger: LedgerPeriodReport | null,
): Promise<PayrollRegime> {
  const date = monthEnd(month);
  if (ctx.installed('finance')) {
    try {
      const booksRes = await ctx.query<BooksRegimeState>('finance.books.regime_state', {});
      if (booksRes.status === 'ok') {
        const ent = booksRes.value.entities.find((e) => e.legalEntityId === legalEntityId);
        if (ent) {
          if (ent.scheduled && ent.scheduled.effectiveFrom <= date) {
            return ent.scheduled.regime === 'tt99' ? 'tt99' : 'tt133';
          }
          if (ent.since === null || date >= ent.since) {
            return ent.regime === 'tt99' ? 'tt99' : 'tt133';
          }
        }
      }
    } catch (error) {
      if (
        !(
          error instanceof DomainError &&
          (error.code === 'MODULE_OFF' ||
            error.code === 'FINANCE_LEDGER_UNCONFIGURED' ||
            error.code === 'NOT_FOUND' ||
            error.code === 'QUERY_NOT_FOUND')
        )
      ) {
        throw error;
      }
    }
  }

  if (monthLedger) {
    const has3386 = monthLedger.trialBalance.rows.some((r) => r.accountCode === '3386');
    const has3385 = monthLedger.trialBalance.rows.some((r) => r.accountCode === '3385');
    if (has3386 && !has3385) return 'tt99';
  }
  return 'tt133';
}

export async function computeBhxhFundReconcile(
  ctx: QueryContext,
  rawInput: HrPayrollBhxhReconcileReadInput,
): Promise<HrPayrollBhxhReconcileResult> {
  userOf(ctx.actor);
  const parsed = zHrPayrollBhxhReconcileReadInput.parse(rawInput);
  const entity = await resolveScopedEntity(ctx, parsed.legalEntityId);
  await assertLegalEntityAllowed(ctx, entity.id);

  const month = parsed.month;
  const prevMonth = previousMonth(month);
  const monthsToLoad = [...new Set([month, prevMonth])];

  // 1. Load GL trial balance, frozen runs (current + previous month for D02-LT), latest C12 reconcile, and TK1-TS counts in parallel.
  const [ledgerRes, runs, c12Row, tk1tsRows] = await Promise.all([
    queryLedgerSafely(ctx, month, entity.id),
    ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'month', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity.id)
      .where('status', 'in', [...FROZEN_RUN_STATUSES])
      .where('month', 'in', monthsToLoad)
      .where(legalEntityScopeSql('legal_entity_id'))
      .orderBy('created_at', 'asc')
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.bhxh_c12_reconcile')
      .select([
        'id',
        'status',
        'missing_on_ludy_count',
        'missing_on_c12_count',
        'base_mismatch_count',
        'c12_total_employee_contrib',
        'c12_total_employer_contrib',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity.id)
      .where('period_month', '=', month)
      .where('status', 'in', ['previewed', 'confirmed'])
      .where(legalEntityScopeSql('legal_entity_id'))
      .orderBy(sql`CASE WHEN status = 'confirmed' THEN 0 ELSE 1 END`, 'asc')
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select([
        sql<number>`COUNT(*) FILTER (WHERE erased_at IS NULL AND status = 'active')::int`.as(
          'active_employee_count',
        ),
        sql<number>`COUNT(*) FILTER (WHERE erased_at IS NULL AND status = 'active' AND insurance_number_sealed IS NOT NULL)::int`.as(
          'with_insurance_count',
        ),
        sql<number>`COUNT(*) FILTER (WHERE erased_at IS NULL AND status = 'active' AND insurance_number_sealed IS NULL)::int`.as(
          'missing_insurance_count',
        ),
        sql<number>`COUNT(*) FILTER (WHERE erased_at IS NOT NULL)::int`.as('erased_count'),
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity.id)
      .where(legalEntityScopeSql('legal_entity_id'))
      .execute(),
  ]);

  const regime = await resolveAccountingRegime(ctx, entity.id, month, ledgerRes.report);
  const map = PAYROLL_POSTING_MAPS[regime];

  const monthRuns = runs.filter((r) => r.month === month);
  const monthOfRun = new Map(runs.map((r) => [r.id, r.month]));
  const approvedMonthsSet = new Set(runs.map((r) => r.month));

  // 2. Load calculated payroll lines for `month` and `prevMonth` (numeric & breakdown columns only; zero employee PII).
  const rawLines =
    runs.length === 0
      ? []
      : await ctx.trx
          .selectFrom('ludy_hr.payroll_line')
          .select([
            'run_id',
            'employee_id',
            'kind',
            'adjusts_run_id',
            'gross',
            'employee_insurance',
            'employer_insurance',
            'union_fee',
            'taxable_income',
            'pit',
            'breakdown',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', entity.id)
          .where('run_id', 'in', [...monthOfRun.keys()])
          .where('status', '=', 'calculated')
          .where(legalEntityScopeSql('legal_entity_id'))
          .execute();

  // 3. Aggregate fund-by-fund employee + employer obligations for `month`.
  const fundAccum = new Map<HrBhxhFundCode, { employee: DecimalValue; employer: DecimalValue }>([
    ['social', { employee: money(0), employer: money(0) }],
    ['health', { employee: money(0), employer: money(0) }],
    ['unemployment', { employee: money(0), employer: money(0) }],
    ['union', { employee: money(0), employer: money(0) }],
  ]);

  const addFund = (fund: HrBhxhFundCode, employee: DecimalValue, employer: DecimalValue) => {
    const bucket = fundAccum.get(fund)!;
    bucket.employee = bucket.employee.plus(employee);
    bucket.employer = bucket.employer.plus(employer);
  };

  for (const line of rawLines) {
    if (monthOfRun.get(line.run_id) !== month) continue;
    const unionFee = safeMoney(line.union_fee);
    addFund('union', money(0), unionFee);

    const storedFunds = extractStoredFunds(line.breakdown);
    if (storedFunds !== null) {
      const empSum = storedFunds.reduce((acc, f) => acc.plus(safeMoney(f.employee)), money(0));
      const erSum = storedFunds.reduce((acc, f) => acc.plus(safeMoney(f.employer)), money(0));
      if (
        empSum.equals(safeMoney(line.employee_insurance)) &&
        erSum.equals(safeMoney(line.employer_insurance))
      ) {
        for (const f of storedFunds) {
          const emp = safeMoney(f.employee);
          const er = safeMoney(f.employer);
          if (f.fund === 'health') addFund('health', emp, er);
          else if (f.fund === 'unemployment') addFund('unemployment', emp, er);
          else addFund('social', emp, er);
        }
        continue;
      }
    }
    // Graceful column-level fallback if line lacks detailed fund breakdown.
    addFund('social', safeMoney(line.employee_insurance), safeMoney(line.employer_insurance));
  }

  const tbByCode = new Map<string, TrialBalanceRow>(
    (ledgerRes.report?.trialBalance.rows ?? []).map((r) => [r.accountCode, r]),
  );

  const fundDefs: ReadonlyArray<{ fund: HrBhxhFundCode; accountCode: string }> = [
    { fund: 'social', accountCode: map.social },
    { fund: 'health', accountCode: map.health },
    { fund: 'unemployment', accountCode: map.unemployment },
    { fund: 'union', accountCode: map.union },
  ];

  const funds: HrPayrollBhxhReconcileFundRow[] = fundDefs.map(({ fund, accountCode }) => {
    const acc = fundAccum.get(fund)!;
    const payrollTotal = acc.employee.plus(acc.employer);
    const glRow = tbByCode.get(accountCode);
    const glOpeningCredit = safeMoney(glRow?.openingCredit);
    const glCredit = safeMoney(glRow?.credit);
    const glDebit = safeMoney(glRow?.debit);
    const glClosingCredit = safeMoney(glRow?.closingCredit);
    const delta = payrollTotal.minus(glCredit);
    const unpaidRemaining = computeBhxhFundUnpaidRemaining(payrollTotal, glOpeningCredit, glDebit);
    const status = classifyBhxhFundStatus({
      expectedTotal: payrollTotal,
      glOpeningCredit,
      glCredit,
      glDebit,
    });

    return {
      fund,
      accountCode,
      payrollEmployee: toMoney(acc.employee),
      payrollEmployer: toMoney(acc.employer),
      payrollTotal: toMoney(payrollTotal),
      glCredit: toMoney(glCredit),
      glDebit: toMoney(glDebit),
      glClosingCredit: toMoney(glClosingCredit),
      delta: toMoney(delta),
      unpaidRemaining: toMoney(unpaidRemaining),
      status,
    };
  });

  const socialAcc = fundAccum.get('social')!;
  const healthAcc = fundAccum.get('health')!;
  const unempAcc = fundAccum.get('unemployment')!;
  const unionAcc = fundAccum.get('union')!;

  const payrollEmployeeTotalDec = socialAcc.employee
    .plus(healthAcc.employee)
    .plus(unempAcc.employee);
  const payrollEmployerTotalDec = socialAcc.employer
    .plus(healthAcc.employer)
    .plus(unempAcc.employer);
  const payrollUnionFeeTotalDec = unionAcc.employer;
  const payrollBhxhTotalDec = payrollEmployeeTotalDec.plus(payrollEmployerTotalDec);
  const payrollTotalInsuranceDec = payrollBhxhTotalDec.plus(payrollUnionFeeTotalDec);

  // 4. Compute C12 comparison (3383+3384+3385/3386 vs C12 employee + employer contrib, excluding KPCĐ 3382).
  const c12TotalDec = c12Row
    ? safeMoney(c12Row.c12_total_employee_contrib).plus(safeMoney(c12Row.c12_total_employer_contrib))
    : money(0);
  const c12 = {
    imported: Boolean(c12Row),
    reconcileId: c12Row?.id ?? null,
    status: c12Row?.status ?? null,
    c12Total: toMoney(c12TotalDec),
    payrollBhxhTotal: toMoney(payrollBhxhTotalDec),
    diffTotal: c12Row ? toMoney(c12TotalDec.minus(payrollBhxhTotalDec)) : '0',
    missingCount: c12Row?.missing_on_c12_count ?? 0,
    extraCount: c12Row?.missing_on_ludy_count ?? 0,
    diffCount: c12Row?.base_mismatch_count ?? 0,
  };

  // 5. Compute D02-LT movement counts without opening any sealed fields or selecting employee names.
  const allEmployeeIds = [...new Set(rawLines.map((l) => l.employee_id))];
  if (allEmployeeIds.length > HR_DECLARATION_MAX_PEOPLE) {
    throw new DomainError(
      'EXPORT_TOO_LARGE',
      422,
      `Có hơn ${HR_DECLARATION_MAX_PEOPLE} người trong kỳ đối chiếu này; không xử lý được một lần`,
    );
  }

  let d02Increase = 0;
  let d02Adjust = 0;
  let d02Decrease = 0;

  if (allEmployeeIds.length > 0) {
    const adjustedRunIds = [
      ...new Set(rawLines.flatMap((r) => (r.adjusts_run_id ? [r.adjusts_run_id] : []))),
    ];
    const adjustedMonths = new Map<string, string>();
    if (adjustedRunIds.length > 0) {
      const adjustedRuns = await ctx.trx
        .selectFrom('ludy_hr.payroll_run')
        .select(['id', 'month'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', adjustedRunIds)
        .where(legalEntityScopeSql('legal_entity_id'))
        .execute();
      for (const r of adjustedRuns) adjustedMonths.set(r.id, r.month);
    }

    const [employeeRows, employmentRows] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_hr.payroll_employee')
        .select(['id', 'ended_on', 'erased_at'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entity.id)
        .where('id', 'in', allEmployeeIds)
        .where(legalEntityScopeSql('legal_entity_id'))
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.payroll_employment')
        .select(['employee_id', 'effective_from', 'contract_type'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entity.id)
        .where('employee_id', 'in', allEmployeeIds)
        .where(legalEntityScopeSql('legal_entity_id'))
        .orderBy('effective_from', 'asc')
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute(),
    ]);

    if (employeeRows.length !== allEmployeeIds.length) {
      throw new DomainError(
        'HR_EMPLOYEE_NOT_FOUND',
        409,
        'Một dòng lương nêu một nhân viên không còn trong danh sách',
      );
    }

    const startedOn = new Map<string, string>();
    const contractsByEmployee = new Map<string, DeclarationContractTerm[]>();
    for (const row of employmentRows) {
      const eff = iso(row.effective_from);
      if (!startedOn.has(row.employee_id)) startedOn.set(row.employee_id, eff);
      const list = contractsByEmployee.get(row.employee_id) ?? [];
      list.push({
        effectiveFrom: eff,
        contractType: row.contract_type as DeclarationContractType,
      });
      contractsByEmployee.set(row.employee_id, list);
    }

    // Use employee UUID as placeholder name so zero PII ever enters D02-LT counting.
    const persons: DeclarationPerson[] = employeeRows.map((e) => {
      const erased = e.erased_at !== null;
      return {
        employeeId: e.id,
        name: e.id,
        birthDate: null,
        taxCode: null,
        insuranceNumber: null,
        identityNumber: null,
        position: null,
        workplace: null,
        contracts: erased ? [] : (contractsByEmployee.get(e.id) ?? []),
        startedOn: startedOn.get(e.id) ?? '1900-01-01',
        endedOn: e.ended_on === null ? null : iso(e.ended_on),
        finalizationAuthorizedYears: [],
      };
    });

    const d02Lines: DeclarationLine[] = rawLines.map((r) => ({
      month: monthOfRun.get(r.run_id) as string,
      employeeId: r.employee_id,
      kind: r.kind as 'pay' | 'adjustment',
      gross: String(r.gross ?? '0'),
      employeeInsurance: String(r.employee_insurance ?? '0'),
      employerInsurance: String(r.employer_insurance ?? '0'),
      unionFee: String(r.union_fee ?? '0'),
      taxableIncome: String(r.taxable_income ?? '0'),
      pit: String(r.pit ?? '0'),
      breakdown: declarationBreakdownOf(r.breakdown, r.kind),
      adjustsMonth: r.adjusts_run_id ? (adjustedMonths.get(r.adjusts_run_id) ?? null) : null,
    }));

    const employer: DeclarationEmployer = {
      name: entity.id,
      taxCode: null,
      address: null,
    };

    const { document: d02Doc } = buildD02LtListing({
      month,
      employer,
      persons,
      lines: d02Lines.filter((l) => l.month === month),
      previousLines: approvedMonthsSet.has(prevMonth)
        ? d02Lines.filter((l) => l.month === prevMonth && l.kind === 'pay')
        : null,
      approvedMonths: [...new Set([month, prevMonth].filter((m) => approvedMonthsSet.has(m)))].sort(),
    });

    const d02Rows = d02Doc.sheets[0]?.rows ?? [];
    for (const row of d02Rows) {
      if (row.movement === 'Tăng lao động') d02Increase += 1;
      else if (row.movement === 'Điều chỉnh mức đóng') d02Adjust += 1;
      else if (row.movement === 'Giảm lao động') d02Decrease += 1;
    }
  }

  const tk1tsAgg = tk1tsRows[0];

  return {
    month,
    legalEntityId: entity.id,
    legalEntityName: entity.name,
    regime,
    glAvailable: ledgerRes.report !== null,
    glWarning: ledgerRes.warning,
    approvedRunCount: monthRuns.length,
    payrollEmployeeTotal: toMoney(payrollEmployeeTotalDec),
    payrollEmployerTotal: toMoney(payrollEmployerTotalDec),
    payrollUnionFeeTotal: toMoney(payrollUnionFeeTotalDec),
    payrollTotalInsurance: toMoney(payrollTotalInsuranceDec),
    funds,
    c12,
    movements: {
      d02Increase,
      d02Adjust,
      d02Decrease,
      d02Total: d02Increase + d02Adjust + d02Decrease,
    },
    tk1ts: {
      activeEmployeeCount: tk1tsAgg?.active_employee_count ?? 0,
      withInsuranceCount: tk1tsAgg?.with_insurance_count ?? 0,
      missingInsuranceCount: tk1tsAgg?.missing_insurance_count ?? 0,
      erasedCount: tk1tsAgg?.erased_count ?? 0,
    },
  };
}

const entityTargetOf = (input: { legalEntityId?: string | undefined }) =>
  input.legalEntityId ? { type: 'kernel.legal_entity', id: input.legalEntityId } : null;

export const bhxhReconcileReadQuery = defineQuery({
  name: 'hr.payroll.bhxh_reconcile.read',
  input: zHrPayrollBhxhReconcileReadInput,
  access: MANAGERS,
  sensitive: true,
  target: entityTargetOf,
  auditDetail: (input) => ({
    scope: 'hr.payroll_bhxh_reconcile',
    period_month: `m_${input.month.replace('-', '_')}`,
  }),
  handler: async (ctx, input): Promise<HrPayrollBhxhReconcileResult> =>
    computeBhxhFundReconcile(ctx, input),
});

export const auditBhxhReconcileAi = defineCommand({
  name: 'hr.payroll.bhxh_reconcile.ai_audit',
  input: zHrPayrollBhxhReconcileAiAuditInput,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  writes: [],
  handler: async (ctx, input: HrPayrollBhxhReconcileAiAuditInput): Promise<{ ok: true }> => {
    userOf(ctx.actor);
    const parsed = zHrPayrollBhxhReconcileAiAuditInput.parse(input);
    await resolveScopedEntity(ctx, parsed.legalEntityId);
    ctx.audit({
      month: parsed.month,
      legalEntityId: parsed.legalEntityId,
      regime: parsed.regime,
      outcome: parsed.outcome,
      language: parsed.language,
      mismatchCount: parsed.mismatchCount,
      unpostedCount: parsed.unpostedCount,
      c12Imported: parsed.c12Imported,
      missingInsuranceCount: parsed.missingInsuranceCount,
    });
    return { ok: true };
  },
});

export const hrBhxhReconcileQueries = [bhxhReconcileReadQuery];
export const hrBhxhReconcileCommands = [auditBhxhReconcileAi];
