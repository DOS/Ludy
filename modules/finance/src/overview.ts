// SPDX-License-Identifier: AGPL-3.0-only
// finance.overview (#2631): the Tổng quan of the Kế toán app, read only. Cash (111 and 112), receivables (131), payables (331) and the profit before tax of a
// period, each against the period of the same length right before, the results of the last six months and the period's costs by account group. The figures
// are the statements' own lines (domain/overview.ts builds them with buildB01 and buildB02), read from the same summed balances finance.statements.period
// reads, in ONE statement (#365) so every card and chart sees the same entries even in the query's READ COMMITTED transaction.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import { isInternationalRegime, zFinanceOverviewInput, type AccountingRegime, type FinanceOverview } from '@ludy/kernel-contract';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { readFiscalYearEndMonth } from './fiscal-year.ts';
import { orgBookCurrency } from './book-currency.ts';
import { accountFor } from './domain/account-map.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';
import { buildOverview, overviewMonths, overviewPeriods, overviewSpans } from './domain/overview.ts';
import { asEntries, balances, type BalanceRow } from './statements.ts';
import { effectiveBooksRegime, hasMixedChartSpans, statementsBooks } from './statements-regime.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

// The accounts B01's cash, receivables and payables lines read (113, money in transit, is cash under the TT99 map); the balances query needs nothing else.
const BALANCE_PREFIXES = ['111', '112', '113', '131', '331'];

type Rows = Record<string, BalanceRow[]>;

async function overviewRows(
  ctx: QueryContext,
  entity: string,
  periods: ReturnType<typeof overviewPeriods>,
  months: ReturnType<typeof overviewMonths>,
  regime: AccountingRegime,
): Promise<Rows> {
  const isIntl = isInternationalRegime(regime);
  const balancePrefixes = isIntl
    ? [
        accountFor(regime, 'cash_on_hand'),
        accountFor(regime, 'bank_account'),
        accountFor(regime, 'cash_in_transit'),
        accountFor(regime, 'accounts_receivable'),
        accountFor(regime, 'accounts_payable'),
      ]
    : BALANCE_PREFIXES;
  const resultsPattern = isIntl ? '^[4-8]' : '^[5-8]';
  const balancesTo = (to: string, part: string) =>
    balances(ctx, entity, null, to, false, balancePrefixes, undefined, regime)
      .select(sql.lit(part).as('part'));
  // Revenue, income and expense accounts (classes 5..8 for VN, classes 4..8 for international); year-end closing entries are left out.
  const resultsIn = (from: string, to: string, part: string) =>
    balances(ctx, entity, from, to, true, undefined, undefined, regime)
      .where(sql<boolean>`l.account_code ~ ${resultsPattern}`)
      .select(sql.lit(part).as('part'));
  const parts = [
    balancesTo(periods.to, 'bal_now'),
    balancesTo(periods.previousTo, 'bal_before'),
    resultsIn(periods.from, periods.to, 'res_now'),
    resultsIn(periods.previousFrom, periods.previousTo, 'res_before'),
    ...months.map((m, i) => resultsIn(m.from, m.to, `month_${i}`)),
  ];
  const [first, ...rest] = parts;
  if (!first) throw new Error('the overview reads no part');
  let query = first;
  for (const part of rest) query = query.unionAll(part);
  const rows = await query.orderBy('part').orderBy('account_code').execute();
  const split: Rows = {};
  for (const { part, ...row } of rows) (split[part as string] ??= []).push(row as BalanceRow);
  return split;
}

export async function financeOverview(ctx: QueryContext, input: { range: FinanceOverview['range']; asOf?: string | undefined; legalEntityId?: string | undefined }): Promise<FinanceOverview> {
  const [entity, bookCurrency] = await Promise.all([
    resolveLegalEntity(ctx, input.legalEntityId),
    orgBookCurrency(ctx),
  ]);
  const today = input.asOf ?? (await databaseToday(ctx.trx));
  const fyEndMonth = input.range === 'this_year' ? await readFiscalYearEndMonth(ctx, entity) : 12;
  const periods = overviewPeriods(input.range, today, fyEndMonth);
  const months = overviewMonths(periods.to);
  const eff = await effectiveBooksRegime(ctx, entity, periods.to);
  const isIntl = isInternationalRegime(eff.regime);
  const rows = await overviewRows(ctx, entity, periods, months, eff.regime);
  // The cards and charts are read under the chart the entity's books have on the period's last day; flag when the period, comparison or six months cross a chart change (#5214).
  const spans = overviewSpans(periods, months);
  const books = isIntl
    ? { regime: eff.regime, mixedCharts: await hasMixedChartSpans(ctx, entity, eff.regime, spans) }
    : await statementsBooks(ctx, entity, periods.to, spans);
  const any = await ctx.trx.selectFrom('ludy_finance.journal_entry').select('id').where('org_id', '=', ctx.orgId).where('legal_entity_id', '=', entity).limit(1).executeTakeFirst();
  return buildOverview({
    range: input.range,
    periods,
    legalEntityId: entity,
    balancesNow: asEntries(rows.bal_now ?? [], periods.to, entity, bookCurrency),
    balancesBefore: asEntries(rows.bal_before ?? [], periods.previousTo, entity, bookCurrency),
    resultsNow: asEntries(rows.res_now ?? [], periods.from, entity, bookCurrency),
    resultsBefore: asEntries(rows.res_before ?? [], periods.previousFrom, entity, bookCurrency),
    monthly: months.map((m, i) => ({ ...m, entries: asEntries(rows[`month_${i}`] ?? [], m.from, entity, bookCurrency) })),
    empty: any === undefined,
    regime: books.regime,
    mixedCharts: books.mixedCharts,
    bookCurrency,
  });
}

export const financeOverviewQuery = defineQuery({
  name: 'finance.overview',
  input: zFinanceOverviewInput,
  access: ALL,
  handler: (ctx, input): Promise<FinanceOverview> => financeOverview(ctx, input),
});
