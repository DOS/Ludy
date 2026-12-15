// SPDX-License-Identifier: AGPL-3.0-only
// finance.cit.estimate (#6710, slice 1): the quarterly CIT estimate worksheet of one legal entity, read only. It gives the profit before tax of the year to date from the ledger (classes 5 to 8 without the CIT expense 821,
// closing entries left out, as the year closing reads them), the CIT that profit would owe at the rate of the dated rate table (domain/cit-estimate.ts: the standard rate, or the small-enterprise rate by the prior year's
// revenue where the books cover that whole year), the part of it this quarter adds, and what the books already hold on 3334. It is an ESTIMATE: nothing is filed, and what it does not count is named in the answer.
//
// It runs in the member's own transaction: the entity is the caller's own (resolveLegalEntity), every journal read filters org and entity and the tables' le_scope policy applies; all the balances come in ONE statement so every
// column sees the same entries even in the query's READ COMMITTED transaction. A household pays no CIT (CIT_NOT_FOR_COMPANY), a tax period before the rate table's first year has no rate (CIT_YEAR_UNSUPPORTED) and a quarter
// that has not begun has nothing to read (CIT_QUARTER_NOT_STARTED). A quarter still running is read up to today and says so (`quarterEnded`). It writes nothing.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  CIT_NOT_COUNTED,
  CIT_RATE_FIRST_YEAR,
  zCitInterestCarryforwardEntry,
  zFinanceCitEstimate,
  zFinanceCitEstimateInput,
  type CitInterestCarryforwardEntry,
  type CitYearInputView,
  type FinanceCitEstimate,
} from '@ludy/kernel-contract';
import { money, toMoney } from '@ludy/l10n-vn';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { bookedOn3334, booksCoverPriorYear, citFigures, decideCitRate, profitBeforeTax, revenueBase, type AccountBalance } from './domain/cit-estimate.ts';
import { CIT_PRIOR_PATTERN, citAmount } from './domain/cit-proposal.ts';
import { ledgerPeriod } from './domain/ledger-reports.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { readFiscalYearEndMonth } from './fiscal-year.ts';
import { databaseToday } from './period-lock.ts';
import { balances, type BalanceRow } from './statements.ts';
import { readTt58ProfileView } from './tt58-profile.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export const citNotForCompany = () => new DomainError('CIT_NOT_FOR_COMPANY', 422, 'Hộ kinh doanh không nộp thuế thu nhập doanh nghiệp; bảng ước tính này chỉ dành cho công ty');
export const citTt58PercentageMethod = () =>
  new DomainError(
    'CIT_TT58_PERCENTAGE_METHOD',
    422,
    'Doanh nghiệp siêu nhỏ theo Thông tư 58 đang nộp thuế TNDN theo tỷ lệ % doanh thu; bảng ước tính thuế TNDN theo lợi nhuận không áp dụng',
  );
export const citYearUnsupported = () => new DomainError('CIT_YEAR_UNSUPPORTED', 422, `Bảng thuế suất bắt đầu từ kỳ tính thuế năm ${CIT_RATE_FIRST_YEAR}; hãy chọn một quý từ năm đó`);
export const citQuarterNotStarted = () => new DomainError('CIT_QUARTER_NOT_STARTED', 422, 'Quý này chưa bắt đầu; hãy chọn quý hiện tại hoặc một quý đã qua');

type Rows = Record<string, AccountBalance[]>;

// The day before a date, for the end of the previous quarter.
const dayBefore = (date: string): string => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
};

// Every part's balances in ONE statement: the year to date, the year to date at the previous quarter's end (not for the first quarter), the prior year's sales revenue (only when the books cover that year), and 3334's
// movement of the year and balance to date.
async function readParts(ctx: QueryContext, entity: string, parts: { name: string; from: string | null; to: string; accountPrefixes: readonly string[] }[]): Promise<Rows> {
  const selects = parts.map((p) => balances(ctx, entity, p.from, p.to, true, p.accountPrefixes).select(sql.lit(p.name).as('part')));
  const [first, ...rest] = selects;
  if (!first) throw new Error('the CIT estimate reads no part');
  let query = first;
  for (const part of rest) query = query.unionAll(part);
  const rows = await query.orderBy('part').orderBy('account_code').execute();
  const split: Rows = {};
  for (const { part, ...row } of rows) {
    const r = row as BalanceRow;
    (split[part as string] ??= []).push({ accountCode: r.account_code, debit: r.debit ?? '0', credit: r.credit ?? '0' });
  }
  return split;
}

// The standing entries of a range that credit 3334, as the original entries no reversal undid (whatever the reversal's date), with the credit of each line and whether the entry is tagged as a true-up of a prior year
// (`[cit-prior:<year>]` naming an earlier year than the estimate's, domain/cit-proposal.ts). A reversal dated after the range (the way a wrong year-end entry is undone) still takes its entry out, and a reversal entry is not an accrual.
async function standingCredits3334(ctx: QueryContext, entity: string, year: number, from: string, to: string): Promise<{ credit: string; priorYear: string }> {
  // A true-up counts only when its tag names an earlier year than the estimate's; no tag (or a later or the same year) is an accrual of this year.
  // Only a general journal voucher can carry the tag (the form's request builds it, and the voucher check refuses a typed one): a cash voucher or a party name that happens to hold the text is no true-up.
  const trueUp = sql<boolean>`(e.source_type = 'finance.journal_voucher' AND coalesce(pg_catalog.substring(e.description, ${CIT_PRIOR_PATTERN}::text)::integer, 2147483647) < ${year}::integer)`;
  const row = await ctx.trx
    .selectFrom('ludy_finance.journal_line as l')
    .innerJoin('ludy_finance.journal_entry as e', (join) => join.onRef('e.org_id', '=', 'l.org_id').onRef('e.id', '=', 'l.entry_id'))
    .select([
      sql<string | null>`sum(l.credit) FILTER (WHERE NOT ${trueUp})`.as('credit'),
      sql<string | null>`sum(l.credit) FILTER (WHERE ${trueUp})`.as('prior'),
    ])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.legal_entity_id', '=', entity)
    .where(prefixConditionSql(sql.ref('l.account_code'), '3334'))
    .where('e.entry_date', '>=', from)
    .where('e.entry_date', '<=', to)
    .where('e.reverses_entry_id', 'is', null)
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)`)
    .executeTakeFirst();
  return { credit: row?.credit ?? '0', priorYear: row?.prior ?? '0' };
}

// A date column as YYYY-MM-DD, whatever the driver returns.
const day = (value: string | Date): string => (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10);
const NONE: CitYearInputView = {
  foundedOn: null,
  filedRevenue: null,
  expectedRevenue: null,
  relatedCompany: false,
  hasRelatedPartyTransactions: false,
  priorDisallowedInterestCarryforward: [],
  registeredCharterCapital: null,
};

function parseCarryforward(raw: unknown): CitInterestCarryforwardEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: CitInterestCarryforwardEntry[] = [];
  for (const item of raw) {
    const parsed = zCitInterestCarryforwardEntry.safeParse(item);
    if (parsed.success) {
      out.push({
        originYear: parsed.data.originYear,
        remainingAmount: toMoney(money(parsed.data.remainingAmount)),
      });
    }
  }
  return out;
}

// What a person entered for a tax year and the year before it (ludy_finance.cit_year_input), nothing known where there is no row. The caller reads through le_scope, so an entity it may not see reads as none.
export async function readYearInputs(ctx: Pick<QueryContext, 'trx' | 'orgId'>, entity: string, year: number): Promise<{ thisYear: CitYearInputView; priorYear: CitYearInputView }> {
  const rows = await ctx.trx
    .selectFrom('ludy_finance.cit_year_input')
    .select([
      'tax_year',
      'founded_on',
      'filed_revenue',
      'expected_revenue',
      'related_company',
      'has_related_party_transactions',
      'prior_disallowed_interest_carryforward',
      'registered_charter_capital',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .where('tax_year', 'in', [year, year - 1])
    .execute();
  const view = (taxYear: number): CitYearInputView => {
    const row = rows.find((r) => Number(r.tax_year) === taxYear);
    if (!row) return { ...NONE, priorDisallowedInterestCarryforward: [] };
    return {
      foundedOn: row.founded_on === null ? null : day(row.founded_on),
      filedRevenue: row.filed_revenue === null ? null : toMoney(money(row.filed_revenue)),
      expectedRevenue: row.expected_revenue === null ? null : toMoney(money(row.expected_revenue)),
      relatedCompany: row.related_company,
      hasRelatedPartyTransactions: row.has_related_party_transactions,
      priorDisallowedInterestCarryforward: parseCarryforward(row.prior_disallowed_interest_carryforward),
      registeredCharterCapital: row.registered_charter_capital === null ? null : toMoney(money(row.registered_charter_capital)),
    };
  };
  return { thisYear: view(year), priorYear: view(year - 1) };
}

export async function financeCitEstimate(ctx: QueryContext, input: { quarter: string; legalEntityId?: string | undefined }, asOf?: string): Promise<FinanceCitEstimate> {
  const entity = await resolveLegalEntity(ctx, input.legalEntityId);
  const entityRow = await ctx.trx.selectFrom('ludy_kernel.legal_entity').select('kind').where('org_id', '=', ctx.orgId).where('id', '=', entity).executeTakeFirstOrThrow();
  if (entityRow.kind === 'household') throw citNotForCompany();
  const period = ledgerPeriod(input.quarter);
  const year = Number(period.from.slice(0, 4));
  if (year < CIT_RATE_FIRST_YEAR) throw citYearUnsupported();
  const today = asOf ?? (await databaseToday(ctx.trx));
  if (today < period.from) throw citQuarterNotStarted();
  if (year >= 2026) {
    const tt58Profile = await readTt58ProfileView(ctx, entity, { date: period.from, today });
    if (tt58Profile.eligible && tt58Profile.active?.enabled === true && tt58Profile.active.citMethod === 'percentage') {
      throw citTt58PercentageMethod();
    }
  }
  const quarterEnded = period.to < today;
  const to = quarterEnded ? period.to : today;
  const yearStart = `${year}-01-01`;
  // The previous quarter's last day, none for the first quarter (the year to date there is 0).
  const previousEnd = period.from === yearStart ? null : dayBefore(period.from);

  const first = await ctx.trx
    .selectFrom('ludy_finance.journal_entry')
    .select((eb) => eb.fn.min<string | null>('entry_date').as('first'))
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .executeTakeFirst();
  const booksStart = first?.first ? String(first.first).slice(0, 10) : null;
  // What a person entered for this year and the one before (the founding date, the filed return's revenue, an expected revenue, the related-company flag).
  const inputs = await readYearInputs(ctx, entity, year);
  const firstPeriod = inputs.thisYear.foundedOn !== null;
  // A first period has no prior year to read; otherwise the books are read when they hold the whole prior year (or the part of it since the founding date a person gave).
  const knowsPriorYear = !firstPeriod && booksCoverPriorYear(booksStart, year, inputs.priorYear.foundedOn);

  const parts: { name: string; from: string | null; to: string; accountPrefixes: readonly string[] }[] = [
    { name: 'ytd', from: yearStart, to, accountPrefixes: ['5', '6', '7', '8'] },
    { name: 'booked_year', from: yearStart, to, accountPrefixes: ['3334'] },
    { name: 'booked_all', from: null, to, accountPrefixes: ['3334'] },
  ];
  if (previousEnd !== null) parts.push({ name: 'before', from: yearStart, to: previousEnd, accountPrefixes: ['5', '6', '7', '8'] });
  if (knowsPriorYear) parts.push({ name: 'prior_year', from: `${year - 1}-01-01`, to: `${year - 1}-12-31`, accountPrefixes: ['511', '521', '515', '711'] });
  const rows = await readParts(ctx, entity, parts);

  const priorYearBase = knowsPriorYear ? revenueBase(rows.prior_year ?? []) : null;
  // The table has a row for every year from CIT_RATE_FIRST_YEAR, which was checked above.
  const rate = decideCitRate({
    year,
    relatedCompany: inputs.thisYear.relatedCompany,
    firstPeriod,
    expectedRevenue: inputs.thisYear.expectedRevenue,
    priorFoundedOn: inputs.priorYear.foundedOn,
    filedRevenue: inputs.priorYear.filedRevenue,
    booksRevenue: priorYearBase?.total ?? null,
  });
  if (rate === null) throw citYearUnsupported();
  const profitYtd = profitBeforeTax(rows.ytd ?? []);
  const figures = citFigures(profitYtd, previousEnd === null ? null : profitBeforeTax(rows.before ?? []), rate.percent);
  const standing = await standingCredits3334(ctx, entity, year, yearStart, to);
  const booked = { ...bookedOn3334(rows.booked_year ?? [], rows.booked_all ?? []), priorYearTrueUps: toMoney(money(standing.priorYear)) };

  // The answer is held to the contract before it leaves.
  return zFinanceCitEstimate.parse({
    quarter: period.period,
    legalEntityId: entity,
    year,
    from: yearStart,
    to,
    quarterEnded,
    calendarYear: (await readFiscalYearEndMonth(ctx, entity)) === 12,
    empty: booksStart === null || booksStart > to,
    profitYtd,
    profitQuarter: figures.profitQuarter,
    rate: {
      percent: rate.percent,
      basis: rate.basis,
      priorYearRevenue: rate.revenue,
      revenueSource: rate.revenueSource,
      scaledMonths: rate.scaledMonths,
      unscaledRevenue: rate.unscaledRevenue,
      priorYearParts:
        priorYearBase === null || rate.revenueSource !== 'books' ? null : { sales: priorYearBase.sales, deductions: priorYearBase.deductions, financial: priorYearBase.financial, other: priorYearBase.other },
      source: rate.source,
    },
    estimateYtd: figures.estimateYtd,
    estimateQuarter: figures.estimateQuarter,
    booked,
    toBook: citAmount(figures.estimateYtd, standing.credit),
    notCounted: [...CIT_NOT_COUNTED],
    inputs,
  } satisfies FinanceCitEstimate);
}

export const financeCitEstimateQuery = defineQuery({
  name: 'finance.cit.estimate',
  input: zFinanceCitEstimateInput,
  access: ALL,
  handler: (ctx, input): Promise<FinanceCitEstimate> => financeCitEstimate(ctx, input),
});
