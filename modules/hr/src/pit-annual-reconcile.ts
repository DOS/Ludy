// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 25 (S25-1, #8575): Annual PIT-to-GL 3335 Reconciliation (05-1 + 05-2) & Checklist Readiness.
// Architecture & security invariants:
// - ZERO cross-module SQL: never queries finance SQL tables directly; reads GL 3335 balances strictly
//   via `ctx.query('finance.ledger.period', ...)` using local TrialBalanceRow / LedgerPeriodReport interfaces.
// - Zero employee or contractor PII: selects only numeric PIT amounts and enum checklist statuses.
// - All monetary arithmetic uses `decimal.js` (`money()`, `toMoney()`) from `@ludy/l10n-vn`, never JS floats.
import {
  zHrPayrollPitAnnualAiAuditInput,
  zHrPayrollPitAnnualReconcileInput,
  type HrPayrollPitAnnualAiAuditInput,
  type HrPayrollPitAnnualChecklist,
  type HrPayrollPitAnnualMonthRow,
  type HrPayrollPitAnnualReconcileInput,
  type HrPayrollPitAnnualReconcileResult,
  type HrPitAnnualStatus,
} from '@ludy/kernel-contract';
import { money, toMoney, type DecimalValue } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { MANAGERS, legalEntityScopeSql, userOf } from './employees.ts';
import { resolveScopedEntity } from './executive-dashboard.ts';

const FROZEN_RUN_STATUSES = ['approved', 'paid', 'closed'] as const;
const CONTRACTOR_PAYOUT_STATUSES = ['approved', 'paid'] as const;
const PIT_ACCOUNT_CODE = '3335';
const LEDGER_BATCH_SIZE = 4;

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

export function classifyPitAnnualStatus(args: {
  expectedPit: DecimalValue;
  glOpeningCredit: DecimalValue;
  glCredit: DecimalValue;
  glDebit: DecimalValue;
}): HrPitAnnualStatus {
  const { expectedPit, glOpeningCredit, glCredit, glDebit } = args;
  if (expectedPit.isZero() && glCredit.isZero() && glDebit.isZero()) {
    return 'not_due';
  }
  if (expectedPit.greaterThan(0) && glCredit.isZero()) {
    return glDebit.isZero() ? 'unposted' : 'mismatch';
  }
  if (expectedPit.isZero() && glCredit.isZero() && glDebit.greaterThan(0)) {
    return glDebit.lessThanOrEqualTo(glOpeningCredit) ? 'matched' : 'mismatch';
  }
  if (expectedPit.isZero() && (!glCredit.isZero() || !glDebit.isZero())) {
    return 'mismatch';
  }
  if (!expectedPit.minus(glCredit).isZero()) {
    return 'mismatch';
  }
  const maxAllowedDebit = expectedPit.plus(glOpeningCredit);
  if (glDebit.greaterThan(maxAllowedDebit)) {
    return 'mismatch';
  }
  if (glDebit.greaterThanOrEqualTo(expectedPit)) {
    return 'matched';
  }
  return 'partial_payment';
}

function extract3335Row(report: LedgerPeriodReport | null): TrialBalanceRow | undefined {
  return report?.trialBalance.rows.find((r) => r.accountCode === PIT_ACCOUNT_CODE);
}

async function queryLedgerSafely(
  ctx: QueryContext,
  period: string,
  legalEntityId: string,
): Promise<{ report: LedgerPeriodReport | null; warning: string | null; fatalModuleOff: boolean }> {
  if (!ctx.installed('finance')) {
    return {
      report: null,
      warning: 'Mô-đun Kế toán chưa được cài đặt; không thể đối chiếu sổ cái TK 3335.',
      fatalModuleOff: true,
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
        warning: 'Mô-đun Kế toán chưa được bật cho tổ chức; chưa thể đối chiếu sổ cái TK 3335.',
        fatalModuleOff: true,
      };
    }
    return { report: lookup.value, warning: null, fatalModuleOff: false };
  } catch (error) {
    if (error instanceof DomainError) {
      if (
        error.code === 'MODULE_OFF' ||
        error.code === 'FINANCE_LEDGER_UNCONFIGURED'
      ) {
        return { report: null, warning: error.message, fatalModuleOff: true };
      }
      if (error.code === 'PERIOD_TOO_LARGE' || error.code === 'NOT_FOUND') {
        return { report: null, warning: error.message, fatalModuleOff: false };
      }
    }
    throw error;
  }
}

export async function computePitAnnualReconcile(
  ctx: QueryContext,
  rawInput: HrPayrollPitAnnualReconcileInput,
): Promise<HrPayrollPitAnnualReconcileResult> {
  userOf(ctx.actor);
  const parsed = zHrPayrollPitAnnualReconcileInput.parse(rawInput);
  const entity = await resolveScopedEntity(ctx, parsed.legalEntityId);
  const taxYear = parsed.taxYear;

  const monthsList = Array.from(
    { length: 12 },
    (_, idx) => `${taxYear}-${String(idx + 1).padStart(2, '0')}`,
  );
  const fromMonth = monthsList[0]!;
  const toMonth = monthsList[11]!;

  // 1. Load frozen payroll runs (05-1), approved/paid contractor payouts (05-2), and pit_finalization_item counts.
  const [runs, contractorPayouts, finalizationRows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'month'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity.id)
      .where('status', 'in', [...FROZEN_RUN_STATUSES])
      .where('month', 'in', monthsList)
      .where(legalEntityScopeSql('legal_entity_id'))
      .orderBy('month', 'asc')
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.contractor_payout')
      .select(['payout_month', 'pit_amount'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity.id)
      .where('status', 'in', [...CONTRACTOR_PAYOUT_STATUSES])
      .where('payout_month', '>=', fromMonth)
      .where('payout_month', '<=', toMonth)
      .where(legalEntityScopeSql('legal_entity_id'))
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.pit_finalization_item')
      .select([
        'eligibility_status',
        'authorization_status',
        'certificate_03_issued',
        'erased_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity.id)
      .where('tax_year', '=', taxYear)
      .where(legalEntityScopeSql('legal_entity_id'))
      .execute(),
  ]);

  const runIds = runs.map((r) => r.id);
  const payrollLines =
    runIds.length === 0
      ? []
      : await ctx.trx
          .selectFrom('ludy_hr.payroll_line')
          .select(['run_id', 'pit'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', entity.id)
          .where('run_id', 'in', runIds)
          .where('status', '=', 'calculated')
          .execute();

  const runCountByMonth = new Map<string, number>();
  const runMonthById = new Map<string, string>();
  for (const r of runs) {
    runCountByMonth.set(r.month, (runCountByMonth.get(r.month) ?? 0) + 1);
    runMonthById.set(r.id, r.month);
  }

  const employeePitByMonth = new Map<string, DecimalValue>();
  for (const line of payrollLines) {
    const m = runMonthById.get(line.run_id);
    if (!m) continue;
    employeePitByMonth.set(
      m,
      (employeePitByMonth.get(m) ?? money(0)).plus(safeMoney(line.pit)),
    );
  }

  const contractorPitByMonth = new Map<string, DecimalValue>();
  for (const cp of contractorPayouts) {
    const m = cp.payout_month;
    contractorPitByMonth.set(
      m,
      (contractorPitByMonth.get(m) ?? money(0)).plus(safeMoney(cp.pit_amount)),
    );
  }

  // 2. Summarize 08/UQ & 03/TNCN readiness checklist counts (zero PII).
  const checklist: HrPayrollPitAnnualChecklist = {
    total: finalizationRows.length,
    eligible: 0,
    authorized: 0,
    pendingAuth: 0,
    declined: 0,
    missing03Tncn: 0,
    erasedCount: 0,
  };
  for (const item of finalizationRows) {
    if (item.erased_at !== null) {
      checklist.erasedCount += 1;
    }
    if (item.eligibility_status === 'eligible') {
      checklist.eligible += 1;
    }
    if (item.authorization_status === 'authorized') {
      checklist.authorized += 1;
    } else if (
      item.authorization_status === 'not_requested' ||
      item.authorization_status === 'pending_employee' ||
      item.authorization_status === 'pending_sign'
    ) {
      checklist.pendingAuth += 1;
    } else if (item.authorization_status === 'declined') {
      checklist.declined += 1;
    }
    if (
      item.erased_at === null &&
      (item.authorization_status === 'declined' || item.authorization_status === 'not_applicable') &&
      !item.certificate_03_issued
    ) {
      checklist.missing03Tncn += 1;
    }
  }

  // 3. Query GL 3335 for annual period + 12 months in bounded parallel batches.
  const annualRes = await queryLedgerSafely(ctx, String(taxYear), entity.id);
  const rawGlWarning: string | null = annualRes.warning;
  const monthLedgers = new Map<string, LedgerPeriodReport | null>();
  let allMonthsOk = !annualRes.fatalModuleOff;
  let monthFailureWarning: string | null = null;

  if (!annualRes.fatalModuleOff) {
    for (let i = 0; i < monthsList.length; i += LEDGER_BATCH_SIZE) {
      const batch = monthsList.slice(i, i + LEDGER_BATCH_SIZE);
      const results = await Promise.all(
        batch.map(async (m) => ({
          month: m,
          res: await queryLedgerSafely(ctx, m, entity.id),
        })),
      );
      for (const { month: m, res } of results) {
        monthLedgers.set(m, res.report);
        if (!res.report) {
          allMonthsOk = false;
          if (!monthFailureWarning && res.warning) monthFailureWarning = res.warning;
        }
      }
    }
  }

  const useMonthlyFallback = annualRes.report === null && allMonthsOk;
  const glAvailable = (annualRes.report !== null || useMonthlyFallback) && allMonthsOk;
  const glWarning = useMonthlyFallback ? null : (rawGlWarning ?? monthFailureWarning);

  // 4. Build 12 monthly rows & aggregate annual expected PIT.
  let employeePitTotal = money(0);
  let contractorPitTotal = money(0);

  const months: HrPayrollPitAnnualMonthRow[] = monthsList.map((m) => {
    const empPit = employeePitByMonth.get(m) ?? money(0);
    const conPit = contractorPitByMonth.get(m) ?? money(0);
    const expectedPit = empPit.plus(conPit);
    employeePitTotal = employeePitTotal.plus(empPit);
    contractorPitTotal = contractorPitTotal.plus(conPit);

    const row3335 = extract3335Row(monthLedgers.get(m) ?? null);
    const glOpeningCredit = safeMoney(row3335?.openingCredit);
    const glCredit = safeMoney(row3335?.credit);
    const glDebit = safeMoney(row3335?.debit);
    const delta = expectedPit.minus(glCredit);

    return {
      month: m,
      frozenRunCount: runCountByMonth.get(m) ?? 0,
      employeePit: toMoney(empPit),
      contractorPit: toMoney(conPit),
      expectedPit: toMoney(expectedPit),
      gl3335Credit: toMoney(glCredit),
      gl3335Debit: toMoney(glDebit),
      delta: toMoney(delta),
      status: classifyPitAnnualStatus({
        expectedPit,
        glOpeningCredit,
        glCredit,
        glDebit,
      }),
    };
  });

  const expectedTotalPit = employeePitTotal.plus(contractorPitTotal);
  const annualRow3335 = extract3335Row(annualRes.report);
  const janRow3335 = extract3335Row(monthLedgers.get(monthsList[0]!) ?? null);
  const decRow3335 = extract3335Row(monthLedgers.get(monthsList[11]!) ?? null);
  const sumMonthlyFallback = annualRes.report === null && !annualRes.fatalModuleOff;
  const gl3335OpeningCredit = safeMoney(
    sumMonthlyFallback ? janRow3335?.openingCredit : annualRow3335?.openingCredit,
  );
  const gl3335OpeningDebit = safeMoney(
    sumMonthlyFallback ? janRow3335?.openingDebit : annualRow3335?.openingDebit,
  );
  const gl3335AnnualCredit = sumMonthlyFallback
    ? months.reduce((acc, m) => acc.plus(safeMoney(m.gl3335Credit)), money(0))
    : safeMoney(annualRow3335?.credit);
  const gl3335AnnualDebit = sumMonthlyFallback
    ? months.reduce((acc, m) => acc.plus(safeMoney(m.gl3335Debit)), money(0))
    : safeMoney(annualRow3335?.debit);
  const gl3335ClosingCredit = safeMoney(
    sumMonthlyFallback ? decRow3335?.closingCredit : annualRow3335?.closingCredit,
  );
  const gl3335ClosingDebit = safeMoney(
    sumMonthlyFallback ? decRow3335?.closingDebit : annualRow3335?.closingDebit,
  );

  const annualDelta = expectedTotalPit.minus(gl3335AnnualCredit);
  const rawUnpaid = expectedTotalPit.minus(gl3335AnnualDebit);
  const unpaidRemaining = rawUnpaid.isPositive() ? rawUnpaid : money(0);
  const status = classifyPitAnnualStatus({
    expectedPit: expectedTotalPit,
    glOpeningCredit: gl3335OpeningCredit,
    glCredit: gl3335AnnualCredit,
    glDebit: gl3335AnnualDebit,
  });

  return {
    legalEntityId: entity.id,
    legalEntityName: entity.name,
    taxYear,
    glAvailable,
    glWarning,
    employeePitTotal: toMoney(employeePitTotal),
    contractorPitTotal: toMoney(contractorPitTotal),
    expectedTotalPit: toMoney(expectedTotalPit),
    gl3335OpeningCredit: toMoney(gl3335OpeningCredit),
    gl3335OpeningDebit: toMoney(gl3335OpeningDebit),
    gl3335AnnualCredit: toMoney(gl3335AnnualCredit),
    gl3335AnnualDebit: toMoney(gl3335AnnualDebit),
    gl3335ClosingCredit: toMoney(gl3335ClosingCredit),
    gl3335ClosingDebit: toMoney(gl3335ClosingDebit),
    annualDelta: toMoney(annualDelta),
    unpaidRemaining: toMoney(unpaidRemaining),
    status,
    months,
    checklist,
  };
}

const entityTargetOf = (input: { legalEntityId?: string | undefined }) =>
  input.legalEntityId ? { type: 'kernel.legal_entity', id: input.legalEntityId } : null;

export const pitAnnualReconcileQuery = defineQuery({
  name: 'hr.payroll.pit_annual.reconcile',
  input: zHrPayrollPitAnnualReconcileInput,
  access: MANAGERS,
  sensitive: true,
  target: entityTargetOf,
  auditDetail: (input) => ({ scope: 'hr.payroll_pit_annual_reconcile', tax_year: `y_${input.taxYear}` }),
  handler: async (ctx, input): Promise<HrPayrollPitAnnualReconcileResult> =>
    computePitAnnualReconcile(ctx, input),
});

export const auditPitAnnualReconcileAi = defineCommand({
  name: 'hr.payroll.pit_annual.ai_audit',
  input: zHrPayrollPitAnnualAiAuditInput,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  writes: [],
  handler: async (ctx, input: HrPayrollPitAnnualAiAuditInput): Promise<{ ok: true }> => {
    userOf(ctx.actor);
    const parsed = zHrPayrollPitAnnualAiAuditInput.parse(input);
    await resolveScopedEntity(ctx, parsed.legalEntityId);
    ctx.audit({
      taxYear: parsed.taxYear,
      legalEntityId: parsed.legalEntityId,
      outcome: parsed.outcome,
      language: parsed.language,
      mismatchMonths: parsed.mismatchMonths,
      unpostedMonths: parsed.unpostedMonths,
      missing03Tncn: parsed.missing03Tncn,
      pendingAuth: parsed.pendingAuth,
    });
    return { ok: true };
  },
});

export const hrPitAnnualReconcileQueries = [pitAnnualReconcileQuery];
export const hrPitAnnualReconcileCommands = [auditPitAnnualReconcileAi];
