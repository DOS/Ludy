// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 24 (S24-1, #8527): Payroll-to-GL Reconciliation (334/338x/3335/141) & 05/KK-TNCN <-> 3335 PIT Tie-Out.
// Architecture & security invariants:
// - ZERO cross-module SQL: never queries finance SQL tables directly; reads books regime via `ctx.tryRun('finance.payroll_posting.regime', ...)`
//   and GL trial balance via `ctx.query('finance.ledger.period', ...)`.
// - Non-blocking while #2535 account map is `commentary`: computes expected accrual obligations via `@ludy/l10n-vn` `buildPosting` + `PAYROLL_POSTING_MAPS`
//   without throwing 409, surfacing `mapStatus` and `adjustmentRuleStatus` transparently.
// - Zero employee PII: reads aggregate/line numeric columns and `pay_function` only (never employee names, CCCD, tax codes, or bank accounts).
// - All monetary arithmetic uses `decimal.js` (`money()`, `toMoney()`) from `@ludy/l10n-vn`, never JS numbers.
import { sql } from 'kysely';
import {
  PAYROLL_PAYMENT_COMMAND,
  PAYROLL_POSTING_COMMAND,
  PAYROLL_REGIMES,
  zHrPayrollGlReconcileAiAuditInput,
  zHrPayrollGlReconcileReadInput,
  type HrGlReconcileAccountKind,
  type HrGlReconcileAccountStatus,
  type HrGlReconcilePitStatus,
  type HrPayrollGlReconcileAccountRow,
  type HrPayrollGlReconcileAiAuditInput,
  type HrPayrollGlReconcileExpenseRow,
  type HrPayrollGlReconcilePitTieOut,
  type HrPayrollGlReconcileReadInput,
  type HrPayrollGlReconcileResult,
} from '@ludy/kernel-contract';
import {
  PAY_FUNCTIONS,
  PAYROLL_POSTING_MAPS,
  PostingRefusedError,
  buildPosting,
  money,
  toMoney,
  type DecimalValue,
  type PayFunction,
  type PayrollRegime,
  type PostingLine,
} from '@ludy/l10n-vn';
import { DomainError, defineCommand, type CommandContext } from '@ludy/kernel-runtime';
import { quarterMonths } from './declarations.ts';
import { MANAGERS, legalEntityScopeSql, userOf } from './employees.ts';
import { resolveScopedEntity } from './executive-dashboard.ts';
import { monthEnd } from './payroll-dates.ts';

const FROZEN_STATUSES = ['approved', 'paid', 'closed'] as const;
const FUNDS = ['retirement_death', 'sickness_maternity', 'work_accident', 'health', 'unemployment'] as const;

interface TrialBalanceRowLite {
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

interface LedgerReportLite {
  trialBalance: {
    rows: TrialBalanceRowLite[];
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

function extractFunds(breakdown: unknown): StoredFund[] | null {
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

function extractDeductions(breakdown: unknown): { advance: string; other: string } | null {
  const obj = parseJsonObject(breakdown);
  const d = parseJsonObject(obj?.deductions);
  if (!d || typeof d.advance !== 'string' || typeof d.damage !== 'string' || typeof d.other !== 'string') {
    return null;
  }
  return {
    advance: d.advance,
    other: toMoney(money(d.damage).plus(money(d.other))),
  };
}

function quarterOfMonth(month: string): string {
  const year = month.slice(0, 4);
  const m = Number(month.slice(5, 7));
  const q = Math.floor((m - 1) / 3) + 1;
  return `${year}-Q${q}`;
}

function indexTrialBalance(rows: readonly TrialBalanceRowLite[]): Map<string, TrialBalanceRowLite> {
  const map = new Map<string, TrialBalanceRowLite>();
  for (const row of rows) {
    map.set(row.accountCode, row);
  }
  return map;
}

function classifyAccountStatus(args: {
  kind: HrGlReconcileAccountKind;
  expectedAccrued: DecimalValue;
  glOpeningCredit: DecimalValue;
  glPeriodCredit: DecimalValue;
  glPeriodDebit: DecimalValue;
}): HrGlReconcileAccountStatus {
  const { kind, expectedAccrued, glOpeningCredit, glPeriodCredit, glPeriodDebit } = args;
  const accrualDelta = expectedAccrued.minus(glPeriodCredit);

  // 141 is an advance recovery clearing account: new advances disbursed in the month appear on Dr 141,
  // while payroll deduction recovery is Cr 141. Compare expectedAccrued vs glPeriodCredit only.
  if (kind === 'advance_recovery') {
    if (expectedAccrued.isZero() && glPeriodCredit.isZero()) return 'not_due';
    if (expectedAccrued.greaterThan(0) && glPeriodCredit.isZero()) return 'unposted';
    if (accrualDelta.isZero()) return 'matched';
    return 'mismatch';
  }

  if (expectedAccrued.isZero() && glPeriodCredit.isZero() && glPeriodDebit.isZero()) {
    return 'not_due';
  }
  if (expectedAccrued.greaterThan(0) && glPeriodCredit.isZero()) {
    return glPeriodDebit.isZero() ? 'unposted' : 'mismatch';
  }
  if (expectedAccrued.isZero() && (!glPeriodCredit.isZero() || !glPeriodDebit.isZero())) {
    return 'mismatch';
  }
  if (!accrualDelta.isZero()) {
    return 'mismatch';
  }
  // Accrual credit matches expectedAccrued exactly. Check settlement debit progress.
  const maxAllowedDebit = expectedAccrued.plus(glOpeningCredit);
  if (glPeriodDebit.greaterThan(maxAllowedDebit)) {
    return 'mismatch';
  }
  if (glPeriodDebit.greaterThanOrEqualTo(expectedAccrued)) {
    return 'matched';
  }
  return 'partial_payment';
}

function classifyPitTieOutStatus(args: {
  quarterExpectedPit: DecimalValue;
  quarterGl3335Credit: DecimalValue;
}): HrGlReconcilePitStatus {
  const { quarterExpectedPit, quarterGl3335Credit } = args;
  if (quarterExpectedPit.isZero() && quarterGl3335Credit.isZero()) return 'not_due';
  if (quarterExpectedPit.greaterThan(0) && quarterGl3335Credit.isZero()) return 'unposted';
  if (quarterExpectedPit.minus(quarterGl3335Credit).isZero()) return 'matched';
  return 'mismatch';
}

async function resolveFinanceRegime(
  ctx: CommandContext,
  legalEntityId: string,
  date: string,
): Promise<{ regime: PayrollRegime; chartVersion: string; regimeSource: 'finance' | 'fallback_tt133' }> {
  if (ctx.installed('finance')) {
    try {
      const res = await ctx.tryRun<{ regime: string; chartVersion: string }>(
        'finance.payroll_posting.regime',
        { legalEntityId, date },
        {
          recover: (refusal) =>
            refusal.code === 'MODULE_OFF' ||
            refusal.code === 'NOT_FOUND' ||
            refusal.code === 'FINANCE_LEDGER_UNCONFIGURED',
        },
      );
      if (res.status === 'ok' && (PAYROLL_REGIMES as readonly string[]).includes(res.value.regime)) {
        return {
          regime: res.value.regime as PayrollRegime,
          chartVersion: res.value.chartVersion || '2026.1',
          regimeSource: 'finance',
        };
      }
    } catch (err) {
      if (!(err instanceof DomainError && err.code === 'COMMAND_NOT_FOUND')) {
        throw err;
      }
    }
  }
  return { regime: 'tt133', chartVersion: '2026.1', regimeSource: 'fallback_tt133' };
}

async function queryLedgerPeriodSafely(
  ctx: CommandContext,
  period: string,
  legalEntityId: string,
): Promise<LedgerReportLite | null> {
  if (!ctx.installed('finance')) return null;
  try {
    const res = await ctx.query<LedgerReportLite>('finance.ledger.period', { period, legalEntityId });
    return res.status === 'ok' ? res.value : null;
  } catch (error) {
    if (
      error instanceof DomainError &&
      (error.code === 'MODULE_OFF' ||
        error.code === 'FINANCE_LEDGER_UNCONFIGURED' ||
        error.code === 'PERIOD_TOO_LARGE' ||
        error.code === 'NOT_FOUND')
    ) {
      return null;
    }
    throw error;
  }
}

export async function computePayrollGlReconcile(
  ctx: CommandContext,
  rawInput: HrPayrollGlReconcileReadInput,
): Promise<HrPayrollGlReconcileResult> {
  userOf(ctx.actor);
  const parsed = zHrPayrollGlReconcileReadInput.parse(rawInput);
  const entity = await resolveScopedEntity(ctx, parsed.legalEntityId);
  const month = parsed.month;
  const quarter = quarterOfMonth(month);
  const qMonths = quarterMonths(quarter);

  // 1. Resolve entity's accounting regime via finance command (never reading finance SQL directly).
  const { regime, chartVersion, regimeSource } = await resolveFinanceRegime(ctx, entity.id, monthEnd(month));
  const map = PAYROLL_POSTING_MAPS[regime];

  // 2. Read GL trial balances for `month` and `quarter` via `finance.ledger.period` sequentially on `ctx.trx`.
  const monthLedger = await queryLedgerPeriodSafely(ctx, month, entity.id);
  const quarterLedger = monthLedger !== null ? await queryLedgerPeriodSafely(ctx, quarter, entity.id) : null;
  const glAvailable = monthLedger !== null && quarterLedger !== null;
  const monthTb = indexTrialBalance(monthLedger?.trialBalance.rows ?? []);
  const quarterTb = indexTrialBalance(quarterLedger?.trialBalance.rows ?? []);

  // 3. Load frozen payroll runs (`approved | paid | closed`) across the quarter (including `month`).
  const quarterRuns = await ctx.trx
    .selectFrom('ludy_hr.payroll_run')
    .select(['id', 'month', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity.id)
    .where('status', 'in', [...FROZEN_STATUSES])
    .where('month', 'in', qMonths)
    .where(legalEntityScopeSql('legal_entity_id'))
    .orderBy('month', 'asc')
    .orderBy('created_at', 'asc')
    .execute();

  const monthRuns = quarterRuns.filter((r) => r.month === month);
  const monthRunIds = monthRuns.map((r) => r.id);
  const quarterRunIds = quarterRuns.map((r) => r.id);
  const frozenMonthsSet = new Set(quarterRuns.map((r) => r.month));
  const frozenMonthsInQuarter = qMonths.filter((m) => frozenMonthsSet.has(m));

  // 4. Load calculated payroll lines (numeric & breakdown columns only; ZERO employee PII) for quarter runs.
  const quarterLines =
    quarterRunIds.length === 0
      ? []
      : await ctx.trx
          .selectFrom('ludy_hr.payroll_line as l')
          .leftJoin('ludy_hr.payroll_employment as e', (join) =>
            join.onRef('e.org_id', '=', 'l.org_id').onRef('e.id', '=', 'l.employment_id'),
          )
          .select([
            'l.run_id',
            'l.kind',
            'l.status',
            'l.gross',
            'l.employee_insurance',
            'l.employer_insurance',
            'l.union_fee',
            'l.pit',
            'l.net',
            'l.employer_cost',
            'l.breakdown',
            'e.pay_function',
          ])
          .where('l.org_id', '=', ctx.orgId)
          .where('l.legal_entity_id', '=', entity.id)
          .where('l.run_id', 'in', quarterRunIds)
          .where('l.status', '=', 'calculated')
          .execute();

  const monthRunIdSet = new Set(monthRunIds);
  const monthLines = quarterLines.filter((l) => monthRunIdSet.has(l.run_id));
  const hasAdjustments = monthLines.some((l) => l.kind !== 'pay');

  // 5. Compute expected GL credits & expense debits for `month` via @ludy/l10n-vn `buildPosting`.
  const expectedCreditByAccount = new Map<string, DecimalValue>();
  const expectedExpenseByAccount = new Map<string, DecimalValue>();
  const addExpectedCredit = (account: string, delta: DecimalValue) =>
    expectedCreditByAccount.set(account, (expectedCreditByAccount.get(account) ?? money(0)).plus(delta));
  const addExpectedExpense = (account: string, delta: DecimalValue) =>
    expectedExpenseByAccount.set(account, (expectedExpenseByAccount.get(account) ?? money(0)).plus(delta));

  const postingLines: PostingLine[] = [];
  let incompleteBreakdownLines = 0;

  for (const line of monthLines) {
    const funds = extractFunds(line.breakdown);
    const ded = extractDeductions(line.breakdown);
    const payFn = line.pay_function;
    const validFn = typeof payFn === 'string' && (PAY_FUNCTIONS as readonly string[]).includes(payFn);
    if (
      funds !== null &&
      ded !== null &&
      validFn &&
      line.gross !== null &&
      line.employee_insurance !== null &&
      line.employer_insurance !== null &&
      line.union_fee !== null &&
      line.pit !== null &&
      line.net !== null
    ) {
      const empSum = funds.reduce((acc, f) => acc.plus(f.employee), money(0));
      const erSum = funds.reduce((acc, f) => acc.plus(f.employer), money(0));
      if (empSum.equals(money(line.employee_insurance)) && erSum.equals(money(line.employer_insurance))) {
        postingLines.push({
          payFunction: payFn as PayFunction,
          gross: String(line.gross),
          funds,
          unionFee: String(line.union_fee),
          pit: String(line.pit),
          advance: ded.advance,
          otherDeductions: ded.other,
          net: String(line.net),
        });
        continue;
      }
    }
    incompleteBreakdownLines += 1;
  }

  let builtViaPosting = false;
  if (monthLines.length > 0 && incompleteBreakdownLines === 0 && postingLines.length === monthLines.length) {
    try {
      const built = buildPosting(regime, postingLines);
      const expenseSet = new Set(PAY_FUNCTIONS.map((f) => map.expense[f]));
      for (const jl of built.lines) {
        if (expenseSet.has(jl.account)) {
          addExpectedExpense(jl.account, money(jl.debit).minus(jl.credit));
        } else {
          addExpectedCredit(jl.account, money(jl.credit).minus(jl.debit));
        }
      }
      builtViaPosting = true;
    } catch (err) {
      if (!(err instanceof PostingRefusedError)) {
        throw err;
      }
    }
  }

  if (!builtViaPosting && monthLines.length > 0) {
    // Graceful column-level fallback when lines lack full breakdown/pay_function (never throws 422 on read-only reconcile).
    for (const line of monthLines) {
      const gross = safeMoney(line.gross);
      const employerIns = safeMoney(line.employer_insurance);
      const unionFee = safeMoney(line.union_fee);
      const pit = safeMoney(line.pit);
      const net = safeMoney(line.net);
      const fn: PayFunction =
        typeof line.pay_function === 'string' && (PAY_FUNCTIONS as readonly string[]).includes(line.pay_function)
          ? (line.pay_function as PayFunction)
          : 'admin';
      addExpectedExpense(map.expense[fn], gross.plus(employerIns).plus(unionFee));
      addExpectedCredit(map.wages, net);
      addExpectedCredit(map.union, unionFee);
      addExpectedCredit(map.pit, pit);

      const funds = extractFunds(line.breakdown);
      if (funds) {
        for (const f of funds) {
          const total = safeMoney(f.employee).plus(safeMoney(f.employer));
          if (f.fund === 'health') addExpectedCredit(map.health, total);
          else if (f.fund === 'unemployment') addExpectedCredit(map.unemployment, total);
          else addExpectedCredit(map.social, total);
        }
      } else {
        addExpectedCredit(map.social, safeMoney(line.employee_insurance).plus(employerIns));
      }
      const ded = extractDeductions(line.breakdown);
      if (ded) {
        addExpectedCredit(map.advance, safeMoney(ded.advance));
      }
    }
  }

  // 6. Inspect open/approved finance payroll proposals for `month` runs (no PII).
  let pendingPostingCount = 0;
  let approvedPostingCount = 0;
  let pendingPaymentCount = 0;
  let approvedPaymentCount = 0;
  let latestPendingPostingProposalId: string | null = null;
  let latestPendingPaymentProposalId: string | null = null;

  if (monthRunIds.length > 0) {
    const lowerIds = monthRunIds.map((id) => id.toLowerCase());
    const proposalRows = await ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select(['id', 'command', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('command', 'in', [PAYROLL_POSTING_COMMAND, PAYROLL_PAYMENT_COMMAND])
      .where('status', 'in', ['pending', 'approved', 'executed'])
      .where(sql<boolean>`pg_catalog.lower(request_input ->> 'runId') IN (${sql.join(lowerIds.map((id) => sql`${id}`))})`)
      .orderBy('created_at', 'desc')
      .execute();

    for (const prop of proposalRows) {
      if (prop.command === PAYROLL_POSTING_COMMAND) {
        if (prop.status === 'pending') {
          pendingPostingCount += 1;
          if (!latestPendingPostingProposalId) latestPendingPostingProposalId = prop.id;
        } else {
          approvedPostingCount += 1;
        }
      } else if (prop.command === PAYROLL_PAYMENT_COMMAND) {
        if (prop.status === 'pending') {
          pendingPaymentCount += 1;
          if (!latestPendingPaymentProposalId) latestPendingPaymentProposalId = prop.id;
        } else {
          approvedPaymentCount += 1;
        }
      }
    }
  }

  // 7. Build account reconciliation rows (334, 3383, 3384, 3385/3386, 3382, 3335, 141).
  const targetAccounts: ReadonlyArray<{ accountCode: string; kind: HrGlReconcileAccountKind }> = [
    { accountCode: map.wages, kind: 'wages' },
    { accountCode: map.social, kind: 'social_insurance' },
    { accountCode: map.health, kind: 'health_insurance' },
    { accountCode: map.unemployment, kind: 'unemployment_insurance' },
    { accountCode: map.union, kind: 'union_fee' },
    { accountCode: map.pit, kind: 'pit' },
    { accountCode: map.advance, kind: 'advance_recovery' },
  ];

  let totalExpectedAccrued = money(0);
  let totalGlPeriodCredit = money(0);
  let totalGlPeriodDebit = money(0);
  let totalAccrualDelta = money(0);
  let totalUnpaidRemaining = money(0);

  const accounts: HrPayrollGlReconcileAccountRow[] = targetAccounts.map(({ accountCode, kind }) => {
    const expectedAccrued = expectedCreditByAccount.get(accountCode) ?? money(0);
    const glRow = monthTb.get(accountCode);
    const glOpeningCredit = safeMoney(glRow?.openingCredit);
    const glOpeningDebit = safeMoney(glRow?.openingDebit);
    const glPeriodCredit = safeMoney(glRow?.credit);
    const glPeriodDebit = safeMoney(glRow?.debit);
    const glClosingCredit = safeMoney(glRow?.closingCredit);
    const glClosingDebit = safeMoney(glRow?.closingDebit);
    const accrualDelta = expectedAccrued.minus(glPeriodCredit);
    const rawUnpaid = kind === 'advance_recovery' ? money(0) : expectedAccrued.minus(glPeriodDebit);
    const unpaidRemaining = rawUnpaid.isPositive() ? rawUnpaid : money(0);
    const status = classifyAccountStatus({
      kind,
      expectedAccrued,
      glOpeningCredit,
      glPeriodCredit,
      glPeriodDebit,
    });

    totalExpectedAccrued = totalExpectedAccrued.plus(expectedAccrued);
    totalGlPeriodCredit = totalGlPeriodCredit.plus(glPeriodCredit);
    totalGlPeriodDebit = totalGlPeriodDebit.plus(glPeriodDebit);
    totalAccrualDelta = totalAccrualDelta.plus(accrualDelta);
    totalUnpaidRemaining = totalUnpaidRemaining.plus(unpaidRemaining);

    return {
      accountCode,
      kind,
      expectedAccrued: toMoney(expectedAccrued),
      glOpeningCredit: toMoney(glOpeningCredit),
      glOpeningDebit: toMoney(glOpeningDebit),
      glPeriodCredit: toMoney(glPeriodCredit),
      glPeriodDebit: toMoney(glPeriodDebit),
      glClosingCredit: toMoney(glClosingCredit),
      glClosingDebit: toMoney(glClosingDebit),
      accrualDelta: toMoney(accrualDelta),
      unpaidRemaining: toMoney(unpaidRemaining),
      status,
    };
  });

  // 8. Build expense summary rows by regime cost account.
  const distinctExpenseCodes = [...new Set(PAY_FUNCTIONS.map((f) => map.expense[f]))];
  let totalExpectedExpenseDebit = money(0);
  let totalGlExpenseDebit = money(0);
  const expenseAccounts: HrPayrollGlReconcileExpenseRow[] = distinctExpenseCodes.map((accountCode) => {
    const expectedDebit = expectedExpenseByAccount.get(accountCode) ?? money(0);
    const glPeriodDebit = safeMoney(monthTb.get(accountCode)?.debit);
    const delta = expectedDebit.minus(glPeriodDebit);
    totalExpectedExpenseDebit = totalExpectedExpenseDebit.plus(expectedDebit);
    totalGlExpenseDebit = totalGlExpenseDebit.plus(glPeriodDebit);
    return {
      accountCode,
      expectedDebit: toMoney(expectedDebit),
      glPeriodDebit: toMoney(glPeriodDebit),
      delta: toMoney(delta),
    };
  });

  // 9. Build 05/KK-TNCN <-> 3335 PIT tie-out (monthly & quarter-to-date).
  let monthExpectedPit = money(0);
  for (const line of monthLines) {
    monthExpectedPit = monthExpectedPit.plus(safeMoney(line.pit));
  }
  let quarterExpectedPit = money(0);
  for (const line of quarterLines) {
    quarterExpectedPit = quarterExpectedPit.plus(safeMoney(line.pit));
  }
  const monthGl3335Credit = safeMoney(monthTb.get(map.pit)?.credit);
  const quarterGl3335Row = quarterTb.get(map.pit);
  const quarterGl3335Credit = safeMoney(quarterGl3335Row?.credit);
  const quarterGl3335Debit = safeMoney(quarterGl3335Row?.debit);

  const pitTieOut: HrPayrollGlReconcilePitTieOut = {
    quarter,
    monthExpectedPit: toMoney(monthExpectedPit),
    monthGl3335Credit: toMoney(monthGl3335Credit),
    monthDelta: toMoney(monthExpectedPit.minus(monthGl3335Credit)),
    quarterExpectedPit: toMoney(quarterExpectedPit),
    quarterGl3335Credit: toMoney(quarterGl3335Credit),
    quarterGl3335Debit: toMoney(quarterGl3335Debit),
    quarterDelta: toMoney(quarterExpectedPit.minus(quarterGl3335Credit)),
    frozenMonthsInQuarter,
    status: classifyPitTieOutStatus({
      quarterExpectedPit,
      quarterGl3335Credit,
    }),
  };

  return {
    month,
    quarter,
    legalEntityId: entity.id,
    legalEntityName: entity.name,
    regime,
    chartVersion,
    regimeSource,
    mapStatus: map.status,
    adjustmentRuleStatus: map.adjustments.status,
    glAvailable,
    frozenRunCount: monthRuns.length,
    runIds: monthRunIds,
    hasAdjustments,
    incompleteBreakdownLines,
    proposals: {
      pendingPostingCount,
      approvedPostingCount,
      pendingPaymentCount,
      approvedPaymentCount,
      latestPendingPostingProposalId,
      latestPendingPaymentProposalId,
    },
    totals: {
      expectedAccrued: toMoney(totalExpectedAccrued),
      glPeriodCredit: toMoney(totalGlPeriodCredit),
      glPeriodDebit: toMoney(totalGlPeriodDebit),
      accrualDelta: toMoney(totalAccrualDelta),
      unpaidRemaining: toMoney(totalUnpaidRemaining),
      expectedExpenseDebit: toMoney(totalExpectedExpenseDebit),
      glExpenseDebit: toMoney(totalGlExpenseDebit),
      expenseDelta: toMoney(totalExpectedExpenseDebit.minus(totalGlExpenseDebit)),
    },
    accounts,
    expenseAccounts,
    pitTieOut,
  };
}

export const readPayrollGlReconcile = defineCommand({
  name: 'hr.payroll.gl_reconcile.read',
  input: zHrPayrollGlReconcileReadInput,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  writes: [],
  handler: async (ctx, input): Promise<HrPayrollGlReconcileResult> => {
    const result = await computePayrollGlReconcile(ctx, input);
    const mismatchCount = result.accounts.filter((a) => a.status === 'mismatch').length;
    const unpostedCount = result.accounts.filter((a) => a.status === 'unposted').length;
    ctx.audit({
      month: result.month,
      legalEntityId: result.legalEntityId,
      regime: result.regime,
      frozenRunCount: result.frozenRunCount,
      mismatchCount,
      unpostedCount,
    });
    return result;
  },
});

export const auditPayrollGlReconcileAi = defineCommand({
  name: 'hr.payroll.gl_reconcile.ai_audit',
  input: zHrPayrollGlReconcileAiAuditInput,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  writes: [],
  handler: async (ctx, input: HrPayrollGlReconcileAiAuditInput): Promise<{ ok: true }> => {
    userOf(ctx.actor);
    const parsed = zHrPayrollGlReconcileAiAuditInput.parse(input);
    await resolveScopedEntity(ctx, parsed.legalEntityId);
    ctx.audit({
      month: parsed.month,
      legalEntityId: parsed.legalEntityId,
      regime: parsed.regime,
      outcome: parsed.outcome,
      language: parsed.language,
      mismatchCount: parsed.mismatchCount,
      unpostedCount: parsed.unpostedCount,
    });
    return { ok: true };
  },
});

export const hrPayrollGlReconcileCommands = [readPayrollGlReconcile, auditPayrollGlReconcileAi];
