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
import type { ExpenseBudgetCategory, MemberRole } from '@ludy/db';
import {
  zFinanceExpenseBudgetResetDefaultsInput,
  zFinanceExpenseBudgetResetDefaultsResult,
  zFinanceExpenseBudgetSaved,
  zFinanceExpenseBudgetSetInput,
  zFinanceExpenseBudgets,
  zFinanceExpenseBudgetsGetInput,
  type ExpenseBudgetRegime,
  type FinanceExpenseBudgetResetDefaultsInput,
  type FinanceExpenseBudgetResetDefaultsResult,
  type FinanceExpenseBudgetSaved,
  type FinanceExpenseBudgetSetInput,
  type FinanceExpenseBudgets,
  type FinanceExpenseBudgetsGetInput,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { assertBookAmount, orgBookCurrency } from './book-currency.ts';
import { buildExpenseBudgets, operatingExpensePrefixes, usableDefaultMonths } from './domain/expense-budgets.ts';
import { monthBounds, type MonthAmounts } from './domain/expense-variance.ts';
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
): Promise<MonthAmounts[]> {
  const prefixes = operatingExpensePrefixes(regime);
  const parts = months.map((month) => {
    const { from, to } = monthBounds(month);
    return balances(ctx, entity, from, to, true, prefixes, undefined, regime).select(sql.lit(month).as('part'));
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
    .select(['category', 'budget_amount'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .where('period_ym', '=', input.month)
    .execute();

  const booksStart = first?.first ? String(first.first).slice(0, 10) : null;
  const { regime, months: defaultMonths } = usableDefaultMonths(input.month, today, books, booksStart);
  const monthsToRead = [...defaultMonths, input.month];
  const monthlyAmounts = await operatingMonthlyAmounts(ctx, entity, monthsToRead, regime);

  const manualBudgets = new Map<ExpenseBudgetCategory, string>();
  for (const row of savedRows) {
    manualBudgets.set(row.category, text(new Decimal(row.budget_amount)));
  }

  const built = buildExpenseBudgets({
    month: input.month,
    today,
    books,
    booksStart,
    monthlyAmounts,
    manualBudgets,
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

export const financeExpenseBudgetsGetQuery = defineQuery({
  name: 'finance.expense_budgets.get',
  input: zFinanceExpenseBudgetsGetInput,
  access: ALL,
  handler: (ctx, input): Promise<FinanceExpenseBudgets> => financeExpenseBudgetsGet(ctx, input),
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
      .select(['id', 'budget_amount'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity)
      .where('period_ym', '=', input.month)
      .where('category', '=', input.category)
      .executeTakeFirst();

    const canonicalAmount = assertBookAmount(input.budgetAmount, bookCurrency);
    let savedId: string;
    if (existing) {
      const updated = await ctx.trx
        .updateTable('ludy_finance.expense_budget')
        .set({ budget_amount: canonicalAmount, updated_at: ctx.now })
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
    });

    return zFinanceExpenseBudgetSaved.parse({
      id: savedId,
      legalEntityId: entity,
      month: input.month,
      category: input.category,
      budgetAmount: canonicalAmount,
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

export const expenseBudgetCommands = [financeExpenseBudgetSetCommand, financeExpenseBudgetResetDefaultsCommand];
export const expenseBudgetQueries = [financeExpenseBudgetsGetQuery];
