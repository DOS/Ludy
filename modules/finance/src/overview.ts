// SPDX-License-Identifier: AGPL-3.0-only
// finance.overview (#2631): the Tổng quan of the Kế toán app, read only. Cash (111 and 112), receivables (131), payables (331) and the profit before tax of a
// period, each against the period of the same length right before, the results of the last six months and the period's costs by account group. The figures
// are the statements' own lines (domain/overview.ts builds them with buildB01 and buildB02), read from the same summed balances finance.statements.period
// reads, in ONE statement (#365) so every card and chart sees the same entries even in the query's READ COMMITTED transaction.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  isInternationalRegime,
  zFinanceOverviewInput,
  type AccountingBasis,
  type AccountingRegime,
  type FinanceOverview,
  type OverviewExpense,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { readFiscalYearEndMonth } from './fiscal-year.ts';
import { orgBookCurrency } from './book-currency.ts';
import { accountFor } from './domain/account-map.ts';
import { buildAccrualToCashBridge, buildCashBasisPnl, type CashBasisPnlSummary } from './domain/cash-basis-pnl.ts';
import { canonical, parseDecimal } from './domain/money.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';
import { buildOverview, overviewFigure, overviewMonths, overviewPeriods, overviewSpans } from './domain/overview.ts';
import { asEntries, balances, cashEntriesSql, groupCashEntries, type BalanceRow, type RawCashLine } from './statements.ts';
import { effectiveBooksRegime, hasMixedChartSpans, statementsBooks } from './statements-regime.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

// The accounts B01's cash, receivables and payables lines read (113, money in transit, is cash under the TT99 map); the balances query needs nothing else.
const BALANCE_PREFIXES = ['111', '112', '113', '131', '331'];

type Rows = Record<string, BalanceRow[]>;

interface CashOverviewSnapshot {
  split: Rows;
  cashNow: RawCashLine[];
  cashBefore: RawCashLine[];
  cashMonths: RawCashLine[][];
}

function dayBeforeIso(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  const prev = new Date(Date.UTC(y, m - 1, d - 1));
  return `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, '0')}-${String(prev.getUTCDate()).padStart(2, '0')}`;
}

function sumNetBalance(rows: ReadonlyArray<BalanceRow>, side: 'debit' | 'credit'): string {
  let total = money(0);
  for (const r of rows) {
    const d = parseDecimal(r.debit ?? '0');
    const c = parseDecimal(r.credit ?? '0');
    total = total.plus(side === 'debit' ? d.minus(c) : c.minus(d));
  }
  return canonical(total);
}

function buildCashExpenseMix(now: CashBasisPnlSummary, before: CashBasisPnlSummary): OverviewExpense[] {
  const raw: Array<{ group: OverviewExpense['group']; amount: string; previous: string }> = [
    { group: '632', amount: now.cashCogsSuppliers, previous: before.cashCogsSuppliers },
    { group: '642', amount: now.cashOpex, previous: before.cashOpex },
    { group: '635', amount: now.cashTaxInterest, previous: before.cashTaxInterest },
  ];
  const candidates = raw.filter((r) => !money(r.amount).isZero() || !money(r.previous).isZero());
  const total = candidates.reduce((sum, r) => {
    const v = money(r.amount);
    return v.greaterThan(0) ? sum.plus(v) : sum;
  }, money(0));
  return candidates
    .map((r) => {
      const v = money(r.amount);
      return {
        group: r.group,
        amount: canonical(v),
        previous: canonical(money(r.previous)),
        percent: total.isZero() || !v.greaterThan(0) ? '0.0' : v.dividedBy(total).times(100).toFixed(1),
      };
    })
    .sort((a, b) => money(b.amount).comparedTo(money(a.amount)));
}

async function overviewRows(
  ctx: QueryContext,
  entity: string,
  periods: ReturnType<typeof overviewPeriods>,
  months: ReturnType<typeof overviewMonths>,
  regime: AccountingRegime,
  includeCash?: AccountingBasis,
): Promise<CashOverviewSnapshot> {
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

  if (includeCash !== undefined) {
    const arPrefix = isIntl ? accountFor(regime, 'accounts_receivable') : '131';
    const apPrefix = isIntl ? accountFor(regime, 'accounts_payable') : '331';
    const depPrefixes: readonly string[] = isIntl
      ? [accountFor(regime, 'accumulated_depreciation'), accountFor(regime, 'accumulated_amortization')]
      : ['214'];
    const depExcludeDisposalPrefixes: readonly string[] = isIntl
      ? [accountFor(regime, 'fixed_assets'), accountFor(regime, 'intangible_assets')]
      : ['211', '213', '217'];
    const openDate = dayBeforeIso(periods.from);
    parts.push(
      balances(ctx, entity, null, openDate, false, [arPrefix], undefined, regime).select(sql.lit('ar_open').as('part')),
      balances(ctx, entity, null, periods.to, false, [arPrefix], undefined, regime).select(sql.lit('ar_close').as('part')),
      balances(ctx, entity, null, openDate, false, [apPrefix], undefined, regime).select(sql.lit('ap_open').as('part')),
      balances(ctx, entity, null, periods.to, false, [apPrefix], undefined, regime).select(sql.lit('ap_close').as('part')),
      balances(ctx, entity, periods.from, periods.to, true, depPrefixes, depExcludeDisposalPrefixes, regime).select(sql.lit('dep_now').as('part')),
    );
  }

  const [first, ...rest] = parts;
  if (!first) throw new Error('the overview reads no part');
  let query = first;
  for (const part of rest) query = query.unionAll(part);

  if (includeCash === undefined) {
    const rows = await query.orderBy('part').orderBy('account_code').execute();
    const split: Rows = {};
    for (const { part, ...row } of rows) (split[part as string] ??= []).push(row as BalanceRow);
    return { split, cashNow: [], cashBefore: [], cashMonths: [] };
  }

  const cashPrefixes: readonly string[] = isIntl
    ? [
        accountFor(regime, 'cash_on_hand'),
        accountFor(regime, 'bank_account'),
        accountFor(regime, 'cash_in_transit'),
      ]
    : regime === 'tt99'
      ? ['111', '112', '113']
      : ['111', '112'];

  const needHistory = includeCash === 'cash';
  const cashNowSql = cashEntriesSql(ctx, entity, periods.from, periods.to, cashPrefixes);
  const cashBeforeSql = needHistory
    ? cashEntriesSql(ctx, entity, periods.previousFrom, periods.previousTo, cashPrefixes)
    : sql<RawCashLine[]>`'[]'::json`;
  const monthCashSqls = months.map((m) =>
    needHistory ? cashEntriesSql(ctx, entity, m.from, m.to, cashPrefixes) : sql<RawCashLine[]>`'[]'::json`,
  );

  interface OverviewSnapshotRow {
    balances: Array<BalanceRow & { part: string }>;
    cash_now: RawCashLine[];
    cash_before: RawCashLine[];
    cash_m0: RawCashLine[];
    cash_m1: RawCashLine[];
    cash_m2: RawCashLine[];
    cash_m3: RawCashLine[];
    cash_m4: RawCashLine[];
    cash_m5: RawCashLine[];
  }
  const { rows } = await sql<OverviewSnapshotRow>`
    WITH bal AS (${query})
    SELECT
      (SELECT coalesce(json_agg(json_build_object('part', b.part, 'account_code', b.account_code, 'party_id', b.party_id, 'reversal', b.reversal, 'debit', b.debit::text, 'credit', b.credit::text) ORDER BY b.part, b.account_code), '[]'::json) FROM bal AS b) AS balances,
      ${cashNowSql} AS cash_now,
      ${cashBeforeSql} AS cash_before,
      ${monthCashSqls[0] ?? sql`'[]'::json`} AS cash_m0,
      ${monthCashSqls[1] ?? sql`'[]'::json`} AS cash_m1,
      ${monthCashSqls[2] ?? sql`'[]'::json`} AS cash_m2,
      ${monthCashSqls[3] ?? sql`'[]'::json`} AS cash_m3,
      ${monthCashSqls[4] ?? sql`'[]'::json`} AS cash_m4,
      ${monthCashSqls[5] ?? sql`'[]'::json`} AS cash_m5
  `.execute(ctx.trx);

  const row = rows[0];
  if (!row) throw new Error('the overview snapshot returned no row');
  const split: Rows = {};
  for (const { part, ...b } of row.balances) (split[part] ??= []).push(b);
  return {
    split,
    cashNow: row.cash_now ?? [],
    cashBefore: row.cash_before ?? [],
    cashMonths: [
      row.cash_m0 ?? [],
      row.cash_m1 ?? [],
      row.cash_m2 ?? [],
      row.cash_m3 ?? [],
      row.cash_m4 ?? [],
      row.cash_m5 ?? [],
    ],
  };
}

export async function financeOverview(
  ctx: QueryContext,
  input: {
    range: FinanceOverview['range'];
    asOf?: string | undefined;
    legalEntityId?: string | undefined;
    basis?: AccountingBasis | undefined;
  },
): Promise<FinanceOverview> {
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
  const snapshot = await overviewRows(ctx, entity, periods, months, eff.regime, input.basis);
  const rows = snapshot.split;
  // The cards and charts are read under the chart the entity's books have on the period's last day; flag when the period, comparison or six months cross a chart change (#5214).
  const spans = overviewSpans(periods, months);
  const books = isIntl
    ? { regime: eff.regime, mixedCharts: await hasMixedChartSpans(ctx, entity, eff.regime, spans) }
    : await statementsBooks(ctx, entity, periods.to, spans);
  const any = await ctx.trx.selectFrom('ludy_finance.journal_entry').select('id').where('org_id', '=', ctx.orgId).where('legal_entity_id', '=', entity).limit(1).executeTakeFirst();
  const accrualOverview = buildOverview({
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

  if (input.basis === undefined) {
    return accrualOverview;
  }

  const cashNow = buildCashBasisPnl(groupCashEntries(snapshot.cashNow), books.regime, bookCurrency);
  const cashBridge = buildAccrualToCashBridge({
    regime: books.regime,
    accrualNetProfit: accrualOverview.profit.amount,
    cashNetOperatingProfit: cashNow.cashNetOperatingProfit,
    arOpening: sumNetBalance(rows.ar_open ?? [], 'debit'),
    arClosing: sumNetBalance(rows.ar_close ?? [], 'debit'),
    apOpening: sumNetBalance(rows.ap_open ?? [], 'credit'),
    apClosing: sumNetBalance(rows.ap_close ?? [], 'credit'),
    depreciationPeriod: sumNetBalance(rows.dep_now ?? [], 'credit'),
  });

  if (input.basis === 'accrual') {
    return {
      ...accrualOverview,
      basis: 'accrual',
      cashBridge,
    };
  }

  const cashBefore = buildCashBasisPnl(groupCashEntries(snapshot.cashBefore), books.regime, bookCurrency);
  const cashMonths = months.map((m, i) => {
    const mCash = buildCashBasisPnl(groupCashEntries(snapshot.cashMonths[i] ?? []), books.regime, bookCurrency);
    const costs = money(mCash.cashCogsSuppliers).plus(money(mCash.cashOpex)).plus(money(mCash.cashTaxInterest));
    return {
      month: m.month,
      revenue: mCash.cashRevenue,
      costs: canonical(costs),
      profit: mCash.cashNetOperatingProfit,
    };
  });

  return {
    ...accrualOverview,
    basis: 'cash',
    profit: overviewFigure(cashNow.cashNetOperatingProfit, cashBefore.cashNetOperatingProfit),
    months: cashMonths,
    expenses: buildCashExpenseMix(cashNow, cashBefore),
    unmapped: 0,
    cashBridge,
  };
}

export const financeOverviewQuery = defineQuery({
  name: 'finance.overview',
  input: zFinanceOverviewInput,
  access: ALL,
  handler: (ctx, input): Promise<FinanceOverview> => financeOverview(ctx, input),
});
