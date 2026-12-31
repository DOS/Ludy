// SPDX-License-Identifier: AGPL-3.0-only
// Monthly operating expense budgets (Budget vs Actual, #7929, Wave 65a; Refs #7892, plan docs/plan/expense-budgets-and-recurring-vouchers.md):
// - finance.expense_budgets.get (read-only query, all roles): aggregates live posted 641/642/154 ledger lines for the
//   selected month + eligible trailing 3 ended months in one UNION ALL statement, combined with saved manual caps from
//   ludy_finance.expense_budget (at most 2 bounded SQL reads for ledger + budgets, no N+1).
// - finance.expense_budget.set (R1 internal command, owner/admin, user actors only): upserts one category's monthly cap
//   under a per-entity pg_advisory_xact_lock and audits old/new amounts.
// - finance.expense_budget.reset_defaults (R1 internal command, owner/admin, user actors only): deletes manual caps for
//   a month (or one category) under the entity advisory lock so the read query falls back to trailing 3-month averages.
import { sql } from 'kysely';
import { z } from 'zod';
import type { BudgetLineCategory, ExpenseBudgetCategory, MemberRole } from '@ludy/db';
import {
  EXPENSE_BUDGET_CATEGORIES,
  EXPENSE_BUDGET_WARNING_PCT_DEFAULT,
  zExpenseBudgetMonth,
  zFinanceExpenseBudgetResetDefaultsInput,
  zFinanceExpenseBudgetResetDefaultsResult,
  zFinanceExpenseBudgetSaved,
  zFinanceExpenseBudgetSetInput,
  zFinanceExpenseBudgets,
  zFinanceExpenseBudgetsGetInput,
  zFinanceExpenseBudgetsRollup,
  zFinanceExpenseBudgetsRollupInput,
  zId,
  type ExpenseBudgetRegime,
  type FinanceExpenseBudgetResetDefaultsInput,
  type FinanceExpenseBudgetResetDefaultsResult,
  type FinanceExpenseBudgetSaved,
  type FinanceExpenseBudgetSetInput,
  type FinanceExpenseBudgets,
  type FinanceExpenseBudgetsGetInput,
  type FinanceExpenseBudgetsRollup,
  type FinanceExpenseBudgetsRollupInput,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { assertBookAmount, orgBookCurrency } from './book-currency.ts';
import {
  budgetRollupAccountPrefixes,
  buildBudgetRollup,
  buildExpenseBudgets,
  isCogsAccount,
  isOperatingExpenseAccount,
  isRevenueAccount,
  operatingExpensePrefixes,
  resolveBudgetRollupPeriod,
  usableDefaultMonths,
  type RollupMonthLedgerAmounts,
} from './domain/expense-budgets.ts';
import { accountingBooksOnDate, monthBounds, type BooksRow, type MonthAmounts } from './domain/expense-variance.ts';
import { booksRows } from './expense-variance.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';
import { balances } from './statements.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

const usersOnly = () => new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thiết lập hoặc đặt lại ngân sách chi phí được');

const text = (value: DecimalValue): string => (value.isZero() ? '0' : value.toFixed());

const lockEntity = (ctx: CommandContext, entity: string) =>
  sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`finance.expense_budget:${ctx.orgId}:${entity}`}, 0))`.execute(ctx.trx);

// Net operating expense (debit minus credit) per account code across `months` in ONE UNION ALL statement,
// reusing balances() which excludes closing entries touching the active regime's P&L summary account (911 for VN, 8900 for Global).
async function operatingMonthlyAmounts(
  ctx: QueryContext,
  entity: string,
  months: readonly string[],
  regime: ExpenseBudgetRegime,
  cutoffDate?: string,
): Promise<MonthAmounts[]> {
  const prefixes = operatingExpensePrefixes(regime);
  const parts = months.map((month) => {
    const { from, to } = monthBounds(month);
    const effectiveTo = cutoffDate && month === cutoffDate.slice(0, 7) && to > cutoffDate ? cutoffDate : to;
    return balances(ctx, entity, from, effectiveTo, true, prefixes, undefined, regime).select(sql.lit(month).as('part'));
  });
  const [first, ...rest] = parts;
  if (!first) return [];
  let query = first;
  for (const part of rest) query = query.unionAll(part);
  const rows = await query.orderBy('part').orderBy('account_code').execute();
  const byMonth = new Map<string, Map<string, DecimalValue>>(months.map((m) => [m, new Map()]));
  for (const row of rows) {
    const sums = byMonth.get(row.part as string);
    if (!sums) continue;
    sums.set(row.account_code, (sums.get(row.account_code) ?? new Decimal(0)).plus(row.debit ?? '0').minus(row.credit ?? '0'));
  }
  return months.map((month) => ({
    month,
    rows: [...(byMonth.get(month) ?? new Map<string, DecimalValue>())].map(([accountCode, net]) => ({ accountCode, net: net.toFixed() })),
  }));
}

const OPEX_CATEGORY_SET: ReadonlySet<string> = new Set(EXPENSE_BUDGET_CATEGORIES);

function isOpexCategory(cat: BudgetLineCategory): cat is ExpenseBudgetCategory {
  return OPEX_CATEGORY_SET.has(cat);
}

// Single UNION ALL query reading Revenue, COGS, and OpEx net amounts per month using each month's active regime.
// Target months are clamped to `toDate` so active / historical `asOf` rollups never leak later postings into actuals.
async function rollupMonthlyLedgerAmounts(
  ctx: QueryContext,
  entity: string,
  months: readonly string[],
  books: readonly BooksRow[],
  targetMonths: ReadonlySet<string>,
  toDate: string,
): Promise<RollupMonthLedgerAmounts[]> {
  if (months.length === 0) return [];
  const includedMonths: string[] = [];
  const monthRegimes = new Map<string, ExpenseBudgetRegime>();
  const parts = [];
  for (const month of months) {
    const { from, to } = monthBounds(month);
    const isTarget = targetMonths.has(month);
    if (isTarget && from > toDate) continue;
    const effectiveTo = isTarget && to > toDate ? toDate : to;
    includedMonths.push(month);
    const regime = accountingBooksOnDate(books, effectiveTo).regime;
    monthRegimes.set(month, regime);
    const prefixes = budgetRollupAccountPrefixes(regime);
    parts.push(balances(ctx, entity, from, effectiveTo, true, prefixes, undefined, regime).select(sql.lit(month).as('part')));
  }
  const [first, ...rest] = parts;
  if (!first) return [];
  let query = first;
  for (const part of rest) query = query.unionAll(part);
  const rows = await query.orderBy('part').orderBy('account_code').execute();

  const revByMonth = new Map<string, DecimalValue>(includedMonths.map((m) => [m, new Decimal(0)]));
  const cogsByMonth = new Map<string, DecimalValue>(includedMonths.map((m) => [m, new Decimal(0)]));
  const opexByMonth = new Map<string, Map<string, DecimalValue>>(includedMonths.map((m) => [m, new Map()]));

  for (const row of rows) {
    const m = row.part as string;
    const regime = monthRegimes.get(m);
    if (!regime) continue;
    const debit = new Decimal(row.debit ?? '0');
    const credit = new Decimal(row.credit ?? '0');
    if (isRevenueAccount(row.account_code, regime)) {
      // Credit minus Debit automatically subtracts sales deductions (521 / 4100).
      revByMonth.set(m, (revByMonth.get(m) ?? new Decimal(0)).plus(credit).minus(debit));
    }
    if (isCogsAccount(row.account_code, regime)) {
      cogsByMonth.set(m, (cogsByMonth.get(m) ?? new Decimal(0)).plus(debit).minus(credit));
    }
    if (isOperatingExpenseAccount(row.account_code, regime)) {
      const sums = opexByMonth.get(m);
      if (sums) {
        sums.set(row.account_code, (sums.get(row.account_code) ?? new Decimal(0)).plus(debit).minus(credit));
      }
    }
  }

  return includedMonths.map((month) => ({
    month,
    revenue: text(revByMonth.get(month) ?? new Decimal(0)),
    cogs: text(cogsByMonth.get(month) ?? new Decimal(0)),
    opexRows: [...(opexByMonth.get(month) ?? new Map<string, DecimalValue>())].map(([accountCode, net]) => ({
      accountCode,
      net: net.toFixed(),
    })),
  }));
}

export async function financeExpenseBudgetsGet(ctx: QueryContext, input: FinanceExpenseBudgetsGetInput): Promise<FinanceExpenseBudgets> {
  const [entity, bookCurrency] = await Promise.all([
    resolveLegalEntity(ctx, input.legalEntityId),
    orgBookCurrency(ctx),
  ]);
  const today = await databaseToday(ctx.trx);
  const books = await booksRows(ctx, entity);
  const first = await ctx.trx
    .selectFrom('ludy_finance.journal_entry')
    .select((eb) => eb.fn.min<string | null>('entry_date').as('first'))
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .executeTakeFirst();
  const savedRows = await ctx.trx
    .selectFrom('ludy_finance.expense_budget')
    .select(['category', 'budget_amount', 'warning_pct'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .where('period_ym', '=', input.month)
    .where('category', 'in', [...EXPENSE_BUDGET_CATEGORIES])
    .execute();

  const booksStart = first?.first ? String(first.first).slice(0, 10) : null;
  const { regime, months: defaultMonths } = usableDefaultMonths(input.month, today, books, booksStart);
  const monthsToRead = [...defaultMonths, input.month];
  const monthlyAmounts = await operatingMonthlyAmounts(ctx, entity, monthsToRead, regime, today);

  const manualBudgets = new Map<ExpenseBudgetCategory, string>();
  const manualWarningPcts = new Map<ExpenseBudgetCategory, number>();
  for (const row of savedRows) {
    if (!isOpexCategory(row.category)) continue;
    manualBudgets.set(row.category, text(new Decimal(row.budget_amount)));
    manualWarningPcts.set(row.category, row.warning_pct);
  }

  const built = buildExpenseBudgets({
    month: input.month,
    today,
    books,
    booksStart,
    monthlyAmounts,
    manualBudgets,
    manualWarningPcts,
    bookCurrency,
  });

  return zFinanceExpenseBudgets.parse({
    legalEntityId: entity,
    month: input.month,
    regime: built.regime,
    chartVersion: built.chartVersion,
    kpis: built.kpis,
    categories: built.categories,
    defaultMonthsUsed: built.defaultMonthsUsed,
  });
}

export async function financeExpenseBudgetsRollup(
  ctx: QueryContext,
  input: FinanceExpenseBudgetsRollupInput,
): Promise<FinanceExpenseBudgetsRollup> {
  const [entity, bookCurrency] = await Promise.all([
    resolveLegalEntity(ctx, input.legalEntityId),
    orgBookCurrency(ctx),
  ]);
  const today = input.asOf ?? (await databaseToday(ctx.trx));
  const books = await booksRows(ctx, entity);
  const first = await ctx.trx
    .selectFrom('ludy_finance.journal_entry')
    .select((eb) => eb.fn.min<string | null>('entry_date').as('first'))
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .executeTakeFirst();

  const booksStart = first?.first ? String(first.first).slice(0, 10) : null;
  const resolved = resolveBudgetRollupPeriod(input.period, today);

  const savedRows = await ctx.trx
    .selectFrom('ludy_finance.expense_budget')
    .select(['period_ym', 'category', 'budget_amount', 'warning_pct'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .where('period_ym', 'in', resolved.months)
    .execute();

  // Union target months and all eligible trailing 3-month defaults into ONE UNION ALL SQL read.
  const monthSet = new Set<string>(resolved.months);
  for (const m of resolved.months) {
    for (const dm of usableDefaultMonths(m, today, books, booksStart).months) {
      monthSet.add(dm);
    }
  }
  const allMonths = [...monthSet].sort();
  const targetMonthsSet = new Set<string>(resolved.months);
  const monthlyLedger = await rollupMonthlyLedgerAmounts(ctx, entity, allMonths, books, targetMonthsSet, resolved.toDate);

  const built = buildBudgetRollup({
    period: input.period,
    today,
    books,
    booksStart,
    monthlyLedger,
    manualEntries: savedRows.map((r) => ({
      periodYm: r.period_ym,
      category: r.category,
      budgetAmount: text(new Decimal(r.budget_amount)),
      warningPct: r.warning_pct,
    })),
    bookCurrency,
  });

  return zFinanceExpenseBudgetsRollup.parse({
    legalEntityId: entity,
    ...built,
  });
}

export const financeExpenseBudgetsGetQuery = defineQuery({
  name: 'finance.expense_budgets.get',
  input: zFinanceExpenseBudgetsGetInput,
  access: ALL,
  handler: (ctx, input): Promise<FinanceExpenseBudgets> => financeExpenseBudgetsGet(ctx, input),
});

export const financeExpenseBudgetsRollupQuery = defineQuery({
  name: 'finance.expense_budgets.rollup',
  input: zFinanceExpenseBudgetsRollupInput,
  access: ALL,
  handler: (ctx, input): Promise<FinanceExpenseBudgetsRollup> => financeExpenseBudgetsRollup(ctx, input),
});

export const financeExpenseBudgetSetCommand = defineCommand({
  name: 'finance.expense_budget.set',
  input: zFinanceExpenseBudgetSetInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input: FinanceExpenseBudgetSetInput): Promise<FinanceExpenseBudgetSaved> => {
    if (ctx.actor.type !== 'user') throw usersOnly();
    const [entity, bookCurrency] = await Promise.all([
      resolveLegalEntity(ctx, input.legalEntityId),
      orgBookCurrency(ctx),
    ]);
    await lockEntity(ctx, entity);

    const existing = await ctx.trx
      .selectFrom('ludy_finance.expense_budget')
      .select(['id', 'budget_amount', 'warning_pct'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity)
      .where('period_ym', '=', input.month)
      .where('category', '=', input.category)
      .executeTakeFirst();

    const canonicalAmount = assertBookAmount(input.budgetAmount, bookCurrency);
    const savedWarningPct = input.warningPct ?? existing?.warning_pct ?? EXPENSE_BUDGET_WARNING_PCT_DEFAULT;
    let savedId: string;
    if (existing) {
      const updated = await ctx.trx
        .updateTable('ludy_finance.expense_budget')
        .set({ budget_amount: canonicalAmount, warning_pct: savedWarningPct, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returning(['id'])
        .executeTakeFirstOrThrow();
      savedId = updated.id;
    } else {
      const inserted = await ctx.trx
        .insertInto('ludy_finance.expense_budget')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: entity,
          period_ym: input.month,
          category: input.category,
          budget_amount: canonicalAmount,
          warning_pct: savedWarningPct,
          created_by: ctx.actor.userId,
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();
      savedId = inserted.id;
    }

    ctx.audit({
      budget_id: savedId,
      legal_entity_id: entity,
      period_ym: input.month,
      category: input.category,
      budget_amount: canonicalAmount,
      previous_budget_amount: existing ? text(new Decimal(existing.budget_amount)) : null,
      warning_pct: savedWarningPct,
      previous_warning_pct: existing ? existing.warning_pct : null,
    });

    return zFinanceExpenseBudgetSaved.parse({
      id: savedId,
      legalEntityId: entity,
      month: input.month,
      category: input.category,
      budgetAmount: canonicalAmount,
      warningPct: savedWarningPct,
    });
  },
});

export const financeExpenseBudgetResetDefaultsCommand = defineCommand({
  name: 'finance.expense_budget.reset_defaults',
  input: zFinanceExpenseBudgetResetDefaultsInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input: FinanceExpenseBudgetResetDefaultsInput): Promise<FinanceExpenseBudgetResetDefaultsResult> => {
    if (ctx.actor.type !== 'user') throw usersOnly();
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    await lockEntity(ctx, entity);

    let del = ctx.trx
      .deleteFrom('ludy_finance.expense_budget')
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity)
      .where('period_ym', '=', input.month);

    if (input.category !== undefined) {
      del = del.where('category', '=', input.category);
    } else {
      // Month-wide reset only clears the 7 OpEx categories that fall back to 3-month defaults;
      // revenue_target and cogs_target have no 3-month default and must never be silently wiped.
      del = del.where('category', 'in', [...EXPENSE_BUDGET_CATEGORIES]);
    }

    const removed = await del.returning(['category']).execute();
    const categoriesReset = removed.map((r) => r.category).sort();

    ctx.audit({
      legal_entity_id: entity,
      period_ym: input.month,
      categories_reset: categoriesReset,
    });

    return zFinanceExpenseBudgetResetDefaultsResult.parse({
      legalEntityId: entity,
      month: input.month,
      categoriesReset,
    });
  },
});

export interface FlowBudgetAlertCandidate {
  readonly legalEntityId: string;
  readonly month: string;
  readonly regime: ExpenseBudgetRegime;
  readonly currency: string;
  readonly category: ExpenseBudgetCategory;
  readonly status: 'warning' | 'over';
  readonly threshold: number;
  readonly thresholdBucket: 't80' | 't100';
  readonly warningPct: number;
  readonly percentUsed: string | null;
  readonly usedPercentNumber: number | null;
  readonly budgetAmount: string;
  readonly actualAmount: string;
  readonly remainingAmount: string;
  readonly totalBudget: string;
  readonly totalActual: string;
}

// Read-only system command invoked by Ludy Flows scheduled sweep to surface aggregate-only
// operating expense budget threshold alerts (80%/warningPct and 100%). Zero PII: never returns
// party names, tax codes, template labels, or raw ledger lines.
const flowBudgetAlertsInput = z.strictObject({
  legalEntityId: zId.nullable().optional(),
  month: zExpenseBudgetMonth.optional(),
  minThreshold: z.enum(['warning', 'over']).default('warning'),
  limit: z.number().int().min(1).max(50).default(25),
  excludeRunKeys: z.array(z.string().max(180)).max(500).default([]),
});

async function findFlowBudgetAlerts(
  ctx: QueryContext,
  input: z.infer<typeof flowBudgetAlertsInput>,
): Promise<FlowBudgetAlertCandidate[]> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới được thực hiện việc này');
  }
  const today = await databaseToday(ctx.trx);
    const month = input.month ?? today.slice(0, 7);
    const bookCurrency = await orgBookCurrency(ctx);
    const excludedRunKeys = new Set(input.excludeRunKeys.map((k) => k.toLowerCase()));
    const compactUuid = (id: string) => id.replace(/-/g, '').toLowerCase();

    const entityIds: string[] = [];
    if (input.legalEntityId) {
      entityIds.push(await resolveLegalEntity(ctx, input.legalEntityId));
    } else {
      const entities = await ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .orderBy('is_default', 'desc')
        .orderBy('id', 'asc')
        .limit(20)
        .execute();
      for (const e of entities) entityIds.push(e.id);
    }

    const results: FlowBudgetAlertCandidate[] = [];
    for (const entity of entityIds) {
      if (results.length >= input.limit) break;
      const budgets = await financeExpenseBudgetsGet(ctx, { month, legalEntityId: entity });
      for (const row of budgets.categories) {
        if (results.length >= input.limit) break;
        if (row.status !== 'warning' && row.status !== 'over') continue;
        if (input.minThreshold === 'over' && row.status !== 'over') continue;
        const thresholdBucket: 't80' | 't100' = row.status === 'over' ? 't100' : 't80';
        const runKey = `${compactUuid(entity)}:${month}:${row.category}:${thresholdBucket}`.toLowerCase();
        if (excludedRunKeys.has(runKey)) continue;
        const warningPct = row.warningPct ?? EXPENSE_BUDGET_WARNING_PCT_DEFAULT;
        const threshold = row.status === 'over' ? 100 : warningPct;
        const usedPercentNumber = row.percentUsed !== null ? Number(row.percentUsed) : null;
        results.push({
          legalEntityId: entity,
          month,
          regime: budgets.regime,
          currency: bookCurrency,
          category: row.category,
          status: row.status,
          threshold,
          thresholdBucket,
          warningPct,
          percentUsed: row.percentUsed,
          usedPercentNumber:
            usedPercentNumber !== null && Number.isFinite(usedPercentNumber) ? usedPercentNumber : null,
          budgetAmount: row.budget,
          actualAmount: row.actual,
          remainingAmount: row.remaining,
          totalBudget: budgets.kpis.totalBudget,
          totalActual: budgets.kpis.totalActual,
        });
      }
    }

    return results;
}

export const financeFlowBudgetAlertsCommand = defineCommand({
  name: 'finance.flow.budget_alerts',
  input: flowBudgetAlertsInput,
  risk: 'R0',
  sideEffect: 'none',
  access: 'system',
  handler: findFlowBudgetAlerts,
});

// Read-only system query counterpart to finance.flow.budget_alerts so scheduled sweeps
// never write nested R0 audit_event rows (#14101).
export const financeFlowBudgetAlertsQuery = defineQuery({
  name: 'finance.flow.budget_alerts_eval',
  input: flowBudgetAlertsInput,
  access: 'system',
  handler: findFlowBudgetAlerts,
});

export const expenseBudgetCommands = [
  financeExpenseBudgetSetCommand,
  financeExpenseBudgetResetDefaultsCommand,
  financeFlowBudgetAlertsCommand,
];
export const expenseBudgetQueries = [financeExpenseBudgetsGetQuery, financeExpenseBudgetsRollupQuery, financeFlowBudgetAlertsQuery];
