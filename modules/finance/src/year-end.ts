// SPDX-License-Identifier: AGPL-3.0-only
// finance.year_end: the year-end checklist of the Kế toán screen (#5283), read only. For one legal entity and one calendar year it finds, by a read of the books each, what a person still
// has to do before the year can be closed and its returns filed: the 131, 331, 3387 and 141 balances to look at, the asset months not depreciated, the stock count, the closing entry, the period
// lock, the company returns marked done on the tax calendar, the household's fourth-quarter return prepared, and the e-invoice series of the new year. Every read is scoped by org_id and by the
// entity (and the restrictive le_scope policy of each table applies on top), is a state or a count and never a list, and no amount leaves it. The due dates come from the tax calendar's rules
// (domain/year-end.ts). The coworker's note over the open items is asked of the model elsewhere (apps/kernel finance-year-end-ai.ts); nothing here writes or posts.
import { sql } from 'kysely';
import {
  fiscalYearMonths,
  zFinanceYearEndInput,
  type AccountingRegime,
  type FinanceYearEndInput,
  type TaxObligation,
  type YearEnd,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { orgBookCurrency } from './book-currency.ts';
import { accountFor } from './domain/account-map.ts';
import { minorUnits } from './domain/money.ts';
import { RETURN_OBLIGATION, buildYearEnd, yearLast, yearStart, type YearEndReads } from './domain/year-end.ts';
import { carryResultLines } from './domain/year-closing.ts';
import { isResultCarried, retainedEarningsBalance } from './carry-result.ts';
import { countUnregisteredAssetLines } from './fixed-assets.ts';
import { liveDepreciationLine } from './depreciation-live.ts';
import { householdProfileView } from './household.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday, periodLockedThrough } from './period-lock.ts';
import { effectiveBooksRegime } from './statements-regime.ts';
import { tt58TaxMethodGroup } from './domain/tt58-profile.ts';
import { readTt58ProfileView } from './tt58-profile.ts';
import { closingIsStale, isClosed } from './year-closing.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export interface YearEndReviewPrefixes {
  readonly receivable: string;
  readonly payable: string;
  readonly unearnedRevenue: string;
  readonly employeeAdvances: string;
}

export function yearEndReviewPrefixes(regime: AccountingRegime): YearEndReviewPrefixes {
  return {
    receivable: accountFor(regime, 'accounts_receivable'),
    payable: accountFor(regime, 'accounts_payable'),
    unearnedRevenue: accountFor(regime, 'unearned_revenue'),
    employeeAdvances: accountFor(regime, 'employee_advances'),
  };
}

// The parties and accounts to look at at the fiscal year's last day: a receivable party (131 / 1100) with a credit balance (the customer paid more than was invoiced), a payable party (331 / 2000) with a debit balance (an advance to a
// supplier), any non-zero receivable or payable balance whose journal lines name no party (#6883, which no balance confirmation letter can cover), and an unearned revenue (3387 / 2300) or employee advance (141 / 1130) account with any balance (revenue received in
// advance, an advance to staff). Each is a legitimate state that a person decides on, so the item says "to look at" and never "wrong". Every entry and reversal through the day is summed, so a
// reversed one nets out, as the closing entry reads the result accounts. A party marked as a duplicate (#887) counts under the party kept (#6878), as the trial balance reads it, so a customer's
// invoices on the duplicate and receipts on the kept party do not read as a credit to look at.
async function balancesToReview(
  ctx: QueryContext,
  entity: string,
  year: number,
  fiscalYearEndMonth: number,
  regime: AccountingRegime,
): Promise<{ total: number; partyless: number }> {
  const prefixes = yearEndReviewPrefixes(regime);
  const { rows } = await sql<{ n: string; partyless: string }>`
    SELECT
      pg_catalog.count(*)::text AS n,
      pg_catalog.count(*) FILTER (
        WHERE (${prefixConditionSql(sql.ref('x.account_code'), prefixes.receivable)} OR ${prefixConditionSql(sql.ref('x.account_code'), prefixes.payable)}) AND x.party_id IS NULL
      )::text AS partyless
    FROM (
      SELECT l.account_code, COALESCE(dp.duplicate_of, l.party_id) AS party_id, pg_catalog.sum(l.debit) - pg_catalog.sum(l.credit) AS balance
      FROM ludy_finance.journal_line l
      JOIN ludy_finance.journal_entry j ON j.org_id = l.org_id AND j.id = l.entry_id
      LEFT JOIN ludy_kernel.party dp ON dp.org_id = l.org_id AND dp.id = l.party_id
      WHERE l.org_id = ${ctx.orgId}::uuid AND l.legal_entity_id = ${entity}::uuid AND j.entry_date <= ${yearLast(year, fiscalYearEndMonth)}::date
        AND (${sql.join([prefixes.receivable, prefixes.payable, prefixes.unearnedRevenue, prefixes.employeeAdvances].map((p) => prefixConditionSql(sql.ref('l.account_code'), p)), sql` OR `)})
      GROUP BY l.account_code, COALESCE(dp.duplicate_of, l.party_id)
    ) x
    WHERE (${prefixConditionSql(sql.ref('x.account_code'), prefixes.receivable)} AND (x.balance < 0 OR (x.party_id IS NULL AND x.balance <> 0)))
       OR (${prefixConditionSql(sql.ref('x.account_code'), prefixes.payable)} AND (x.balance > 0 OR (x.party_id IS NULL AND x.balance <> 0)))
       OR (${prefixConditionSql(sql.ref('x.account_code'), prefixes.unearnedRevenue)} AND x.balance <> 0)
       OR (${prefixConditionSql(sql.ref('x.account_code'), prefixes.employeeAdvances)} AND x.balance <> 0)`.execute(ctx.trx);
  return { total: Number(rows[0]?.n ?? 0), partyless: Number(rows[0]?.partyless ?? 0) };
}

// The asset months of the fiscal year not depreciated, through the last month that has ended; null when the entity has no fixed asset or prepaid cost that starts by the year's end.
async function assetMonthsOpen(ctx: QueryContext, entity: string, year: number, today: string, fiscalYearEndMonth: number): Promise<number | null> {
  const bookCurrency = await orgBookCurrency(ctx);
  const minorFactor = new Decimal(10).pow(minorUnits(bookCurrency)).toFixed(0);
  const from = yearStart(year, fiscalYearEndMonth);
  const to = yearLast(year, fiscalYearEndMonth);
  const endedMonths: string[] = [];
  for (const ym of fiscalYearMonths(year, fiscalYearEndMonth)) {
    const y = Number(ym.slice(0, 4));
    const m = Number(ym.slice(5, 7));
    const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
    if (next > today) break;
    endedMonths.push(`${ym}-01`);
  }
  const { rows } = await sql<{ has_assets: boolean; open_months: string }>`
    WITH posted AS (
      SELECT DISTINCT dl.asset_id, dl.month
      FROM ludy_finance.depreciation_line dl
      WHERE dl.org_id = ${ctx.orgId}::uuid
        AND dl.legal_entity_id = ${entity}::uuid
        AND dl.month >= ${from}::date
        AND dl.month <= ${to}::date
        AND ${liveDepreciationLine('dl')}
    )
    SELECT
      EXISTS (
        SELECT 1
        FROM ludy_finance.fixed_asset f
        WHERE f.org_id = ${ctx.orgId}::uuid
          AND f.legal_entity_id = ${entity}::uuid
          AND f.start_month <= ${to}::date
      ) AS has_assets,
      (
        SELECT pg_catalog.count(*)::text
        FROM pg_catalog.unnest(${sql.val(endedMonths)}::date[]) AS m(month)
        JOIN ludy_finance.fixed_asset f
          ON f.org_id = ${ctx.orgId}::uuid
         AND f.legal_entity_id = ${entity}::uuid
         AND f.start_month <= m.month
         AND (f.ended_month IS NULL OR f.ended_month >= m.month)
        CROSS JOIN LATERAL (
          SELECT
            ((EXTRACT(YEAR FROM m.month)::integer - EXTRACT(YEAR FROM f.start_month)::integer) * 12
             + (EXTRACT(MONTH FROM m.month)::integer - EXTRACT(MONTH FROM f.start_month)::integer)) AS month_index
        ) month_calc
        LEFT JOIN posted p ON p.asset_id = f.id AND p.month = m.month
        WHERE p.asset_id IS NULL
          AND month_calc.month_index >= f.brought_forward_months
          AND month_calc.month_index < f.months
          AND f.months > f.brought_forward_months
          AND (
            CASE
              WHEN month_calc.month_index < f.months - 1
              THEN pg_catalog.div(
                (f.cost - f.brought_forward_amount) * ${minorFactor}::numeric,
                NULLIF(f.months - f.brought_forward_months, 0)::numeric
              ) / ${minorFactor}::numeric
              ELSE (f.cost - f.brought_forward_amount)
                - (pg_catalog.div(
                  (f.cost - f.brought_forward_amount) * ${minorFactor}::numeric,
                  NULLIF(f.months - f.brought_forward_months, 0)::numeric
                ) / ${minorFactor}::numeric)
                * (f.months - f.brought_forward_months - 1)
            END
          ) > 0
      ) AS open_months`.execute(ctx.trx);
  if (rows[0]?.has_assets !== true) return null;
  return Number(rows[0]?.open_months ?? 0);
}

// Whether the entity keeps stock (an active stock item) and has a confirmed count dated in the last month of the fiscal year (Law 88/2015/QH13 Art. 40 asks for a count at the end of the accounting year and fixes no window).
async function stockCount(ctx: QueryContext, entity: string, year: number, fiscalYearEndMonth: number): Promise<{ kept: boolean; counted: boolean }> {
  const last = yearLast(year, fiscalYearEndMonth);
  const lastMonthStart = `${last.slice(0, 7)}-01`;
  const { rows } = await sql<{ kept: boolean; counted: boolean }>`
    SELECT
      EXISTS (SELECT 1 FROM ludy_finance.stock_item i WHERE i.org_id = ${ctx.orgId}::uuid AND i.legal_entity_id = ${entity}::uuid AND i.active) AS kept,
      EXISTS (SELECT 1 FROM ludy_finance.stock_count c WHERE c.org_id = ${ctx.orgId}::uuid AND c.legal_entity_id = ${entity}::uuid AND c.status = 'confirmed'
        AND c.count_date >= ${lastMonthStart}::date AND c.count_date <= ${last}::date) AS counted`.execute(ctx.trx);
  return { kept: rows[0]?.kept === true, counted: rows[0]?.counted === true };
}

// The org's tax calendar (the obligations it turned on and the last month of its fiscal year) and which obligations are marked done for the year of this entity. An org that never saved its
// calendar has no obligation turned on, as the Overview's due list shows none for it either.
async function taxMarks(ctx: QueryContext, entity: string, year: number): Promise<YearEndReads['tax']> {
  const profile = await ctx.trx
    .selectFrom('ludy_kernel.tax_profile')
    .select(['obligations', 'fiscal_year_end_month'])
    .where('org_id', '=', ctx.orgId)
    .orderBy('created_at')
    .orderBy('id')
    .limit(1)
    .executeTakeFirst();
  const obligations = (profile?.obligations ?? []) as TaxObligation[];
  const wanted = Object.values(RETURN_OBLIGATION) as TaxObligation[];
  const marks = await ctx.trx
    .selectFrom('ludy_kernel.tax_obligation_done')
    .select('obligation')
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .where('period', '=', String(year))
    .where('obligation', 'in', wanted)
    .execute();
  return { obligations, fiscalYearEndMonth: profile?.fiscal_year_end_month ?? 12, marked: new Set(marks.map((m) => m.obligation as TaxObligation)) };
}

// A household whose profile on the year's last day files the 01/CNKD by percentage, and whether an export of the fourth quarter's worksheet was recorded: the audit row names the entity, the
// book and the period. An export is evidence the worksheet was prepared, not that the return was filed: Ludy never files.
async function householdReturn(ctx: QueryContext, entity: string, year: number): Promise<YearEndReads['householdReturn']> {
  const view = await householdProfileView(ctx, entity, yearLast(year));
  if (view.profile?.pitMethod !== 'percentage') return { required: false, prepared: false };
  const { rows } = await sql<{ prepared: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM ludy_kernel.audit_event a
      WHERE a.org_id = ${ctx.orgId}::uuid AND a.command = 'finance.household.export' AND a.outcome = 'ok' AND a.actor_type <> 'agent'
        AND a.detail ->> 'legalEntityId' = ${entity} AND a.detail ->> 'book' = '01/CNKD' AND a.detail ->> 'period' = ${`${year}-Q4`}
    ) AS prepared`.execute(ctx.trx);
  return { required: true, prepared: rows[0]?.prepared === true };
}

// The entity has an e-invoice connection, and a series whose symbol carries the next year (the symbol's second and third characters are the year's last two digits).
async function einvoiceSeries(ctx: QueryContext, entity: string, year: number): Promise<YearEndReads['einvoice']> {
  const connection = await ctx.trx.selectFrom('ludy_finance.einvoice_connection').select('id').where('org_id', '=', ctx.orgId).where('legal_entity_id', '=', entity).limit(1).executeTakeFirst();
  if (connection === undefined) return { connected: false, nextYearSeries: false };
  const next = String(year + 1).slice(2);
  const series = await ctx.trx
    .selectFrom('ludy_finance.einvoice_series')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .where(sql<string>`pg_catalog.substr(symbol, 2, 2)`, '=', next)
    .limit(1)
    .executeTakeFirst();
  return { connected: true, nextYearSeries: series !== undefined };
}

export async function financeYearEnd(ctx: QueryContext, input: FinanceYearEndInput): Promise<YearEnd> {
  const entity = await resolveLegalEntity(ctx, input.legalEntityId);
  const today = await databaseToday(ctx.trx);
  const kind = await ctx.trx.selectFrom('ludy_kernel.legal_entity').select('kind').where('org_id', '=', ctx.orgId).where('id', '=', entity).executeTakeFirst();
  const household = kind?.kind === 'household';
  const tax = household ? { obligations: [], fiscalYearEndMonth: 12, marked: new Set<TaxObligation>() } : await taxMarks(ctx, entity, input.year);
  const fyEndMonth = tax.fiscalYearEndMonth;
  const stock = await stockCount(ctx, entity, input.year, fyEndMonth);
  const closed = household ? false : await isClosed(ctx, input.year, entity, fyEndMonth);
  const resultCarried = household ? false : await isResultCarried(ctx, input.year, entity);
  const yearEndDate = yearLast(input.year, fyEndMonth);
  const endRegime = household ? 'tt133' : (await effectiveBooksRegime(ctx, entity, yearEndDate)).regime;
  const hasResultToCarry =
    household || resultCarried || !closed
      ? true
      : carryResultLines(await retainedEarningsBalance(ctx, entity, yearEndDate, endRegime), endRegime).length > 0;
  const balances = await balancesToReview(ctx, entity, input.year, fyEndMonth, endRegime);
  let tt58: YearEndReads['tt58'];
  if (!household && input.year >= 2026) {
    const profileView = await readTt58ProfileView(ctx, entity, {
      date: yearStart(input.year, fyEndMonth),
      today,
    });
    if (profileView.eligible && profileView.active?.enabled === true) {
      tt58 = {
        group: tt58TaxMethodGroup(profileView.active.vatMethod, profileView.active.citMethod),
        vatMethod: profileView.active.vatMethod,
        citMethod: profileView.active.citMethod,
      };
    }
  }
  return buildYearEnd(entity, input.year, today, {
    household,
    balances: balances.total,
    partylessBalances: balances.partyless,
    assetMonthsOpen: await assetMonthsOpen(ctx, entity, input.year, today, fyEndMonth),
    unregisteredAssets: await countUnregisteredAssetLines(ctx, entity, yearLast(input.year, fyEndMonth)),
    stockKept: stock.kept,
    stockCounted: stock.counted,
    closed,
    resultCarried,
    hasResultToCarry,
    // Only a year with a closing in force can be stale: one ledger read, skipped for every other year.
    closingStale: closed ? await closingIsStale(ctx, input.year, entity, fyEndMonth) : false,
    lockedThrough: await periodLockedThrough(ctx, entity),
    tax,
    householdReturn: household ? await householdReturn(ctx, entity, input.year) : { required: false, prepared: false },
    einvoice: await einvoiceSeries(ctx, entity, input.year),
    ...(tt58 ? { tt58 } : {}),
  });
}

export const financeYearEndQuery = defineQuery({
  name: 'finance.year_end',
  input: zFinanceYearEndInput,
  access: ALL,
  handler: (ctx, input): Promise<YearEnd> => financeYearEnd(ctx, input),
});
