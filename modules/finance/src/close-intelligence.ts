// SPDX-License-Identifier: AGPL-3.0-only
// Read-only server queries for Wave 39-3 close intelligence (Refs #13831):
// - finance.close_intelligence.variance_memo: tax/GL + MoM/YoY variance explanation memo
// - finance.close_intelligence.cashflow_tax_trends: 3-6 month cashflow & tax trend alerts
// - finance.close_intelligence.close_summary_draft: Email/Zalo executive close summary draft
// Every read is scoped to ctx.orgId and resolveLegalEntity; all math goes through decimal.js.
// Zero writes, zero auto-sending, and honest #13707 empty-org `no_data` semantics.
import { sql, type RawBuilder } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { CIT_RATE_FIRST_YEAR, isInternationalRegime, zCloseMonth, zId } from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { bankBalanceChecks } from './bank-balance-check.ts';
import { orgBookCurrency } from './book-currency.ts';
import { cashFlowPrefixesFor } from './cash-flows.ts';
import { financeCitEstimate } from './cit-estimate.ts';
import { accountFor } from './domain/account-map.ts';
import {
  analyzeCashflowTaxTrends,
  buildPeriodWindow,
  rollOpeningVatCredit,
  rollVatMonth,
  shiftMonth,
  type CashflowTaxLookbackMonths,
  type CashflowTaxPeriodPointInput,
  type CashflowTaxTrendResult,
} from './domain/cashflow-tax-trends.ts';
import {
  buildCloseSummaryDraft,
  type CloseSummaryDraftResult,
  type CloseSummaryMissingSource,
} from './domain/close-summary-draft.ts';
import { canonical } from './domain/money.ts';
import { lockCovers, monthBounds } from './domain/month-close.ts';
import { cfoFlashAccountPrefixes } from './domain/cfo-flash-report.ts';
import { computeVatPayable, positivePayable, quarterOfMonth } from './domain/owner-tax-brief.ts';
import { ledgerPeriod } from './domain/ledger-reports.ts';
import {
  buildVarianceMemo,
  type VarianceMemoFluxInput,
  type VarianceMemoResult,
} from './domain/variance-memo.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { periodLockedThrough } from './period-lock.ts';
import { effectiveBooksRegime } from './statements-regime.ts';
import { financeTaxRiskAuditPeriod } from './tax-risk-audit.ts';
import { CIT_PRIOR_PATTERN } from './domain/cit-proposal.ts';
import { latestRevision } from './source-entry.ts';
import { ledgerVatTurnover } from './vat-ledger-tie.ts';
import { loadMonthlyNotDeductibleVat, loadVatCarryForward, loadVatReport } from './vat.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export const zCloseIntelligencePeriodInput = z.object({
  period: zCloseMonth,
  legalEntityId: zId.optional(),
});
export type CloseIntelligencePeriodInput = z.infer<typeof zCloseIntelligencePeriodInput>;

export const zCloseIntelligenceTrendsInput = z.object({
  period: zCloseMonth,
  lookbackMonths: z.union([z.literal(3), z.literal(4), z.literal(5), z.literal(6)]).optional(),
  legalEntityId: zId.optional(),
});
export type CloseIntelligenceTrendsInput = z.infer<typeof zCloseIntelligenceTrendsInput>;

function anyPrefixSql(column: RawBuilder<unknown>, prefixes: readonly string[]): RawBuilder<boolean> {
  if (prefixes.length === 0) return sql<boolean>`FALSE`;
  const combined = prefixes.slice(1).reduce<RawBuilder<boolean>>(
    (acc, p) => sql<boolean>`${acc} OR ${prefixConditionSql(column, p)}`,
    prefixConditionSql(column, prefixes[0]!),
  );
  return sql<boolean>`(${combined})`;
}

interface CloseIntelAccountMap {
  readonly revenue: readonly string[];
  readonly deductions: readonly string[];
  readonly otherIncome: readonly string[];
  readonly cogsAndExpense: readonly string[];
  readonly cash: readonly string[];
  readonly bank: readonly string[];
  readonly ar: readonly string[];
  readonly ap: readonly string[];
  readonly vatInput: readonly string[];
  readonly vatOutput: readonly string[];
  readonly pit: readonly string[];
  readonly cit: readonly string[];
  readonly fct: readonly string[];
  readonly pnlSummary: string;
}

function accountMapFor(regime: Parameters<typeof cashFlowPrefixesFor>[0]): CloseIntelAccountMap {
  const cfo = cfoFlashAccountPrefixes(regime);
  if (isInternationalRegime(regime)) {
    return {
      revenue: cfo.revenue,
      deductions: cfo.deductions,
      otherIncome: cfo.otherIncome,
      cogsAndExpense: cfo.expenses,
      cash: cfo.cash,
      bank: [accountFor(regime, 'bank_account')],
      ar: cfo.receivables,
      ap: cfo.payables,
      vatInput: [accountFor(regime, 'vat_input')],
      vatOutput: [accountFor(regime, 'vat_output')],
      pit: [],
      cit: [],
      fct: [],
      pnlSummary: accountFor(regime, 'pnl_summary'),
    };
  }
  return {
    revenue: cfo.revenue,
    deductions: cfo.deductions,
    otherIncome: cfo.otherIncome,
    cogsAndExpense: cfo.expenses,
    cash: cfo.cash,
    bank: ['112'],
    ar: cfo.receivables,
    ap: cfo.payables,
    vatInput: ['133'],
    vatOutput: ['3331'],
    pit: ['3335'],
    cit: ['3334'],
    fct: ['33382'],
    pnlSummary: accountFor(regime, 'pnl_summary'),
  };
}

interface PeriodMovementRow {
  period: string;
  entry_count: string;
  revenue: string;
  deductions: string;
  other_income: string;
  cogs_expense: string;
  vat_input: string;
  vat_output: string;
}

interface ClosingBalanceRow {
  entry_count: string;
  cash_closing: string;
  bank_closing: string;
  ar_closing: string;
  ap_closing: string;
  vat_input_closing: string;
  vat_output_closing: string;
  pit_closing: string;
  cit_closing: string;
  fct_closing: string;
}

function periodRangesSql(column: RawBuilder<unknown>, periods: readonly string[]): RawBuilder<boolean> {
  const ranges = periods.map((p) => {
    const b = monthBounds(p);
    return sql<boolean>`(${column} >= ${b.from}::date AND ${column} <= ${b.last}::date)`;
  });
  const combined = ranges.slice(1).reduce<RawBuilder<boolean>>(
    (acc, r) => sql<boolean>`${acc} OR ${r}`,
    ranges[0]!,
  );
  return sql<boolean>`(${combined})`;
}

// Excludes closing journal vouchers so revenue and expense movements reflect actual operating activity.
async function readPeriodMovements(
  ctx: QueryContext,
  entity: string,
  periods: readonly string[],
  map: CloseIntelAccountMap,
): Promise<Map<string, PeriodMovementRow>> {
  const uniquePeriods = [...new Set(periods)].sort();
  if (uniquePeriods.length === 0) return new Map();

  const col = sql.ref('l.account_code');
  const revCond = anyPrefixSql(col, map.revenue);
  const dedCond = anyPrefixSql(col, map.deductions);
  const otherIncCond = anyPrefixSql(col, map.otherIncome);
  const expCond = anyPrefixSql(col, map.cogsAndExpense);
  const vatInCond = anyPrefixSql(col, map.vatInput);
  const vatOutCond = anyPrefixSql(col, map.vatOutput);
  const dateRangeCond = periodRangesSql(sql.ref('e.entry_date'), uniquePeriods);

  const { rows } = await sql<PeriodMovementRow>`
    SELECT
      pg_catalog.to_char(e.entry_date, 'YYYY-MM') AS period,
      pg_catalog.count(DISTINCT e.id)::text AS entry_count,
      COALESCE(pg_catalog.sum(l.credit - l.debit) FILTER (WHERE ${revCond}), 0)::text AS revenue,
      COALESCE(pg_catalog.sum(l.debit - l.credit) FILTER (WHERE ${dedCond}), 0)::text AS deductions,
      COALESCE(pg_catalog.sum(l.credit - l.debit) FILTER (WHERE ${otherIncCond}), 0)::text AS other_income,
      COALESCE(pg_catalog.sum(l.debit - l.credit) FILTER (WHERE ${expCond}), 0)::text AS cogs_expense,
      COALESCE(pg_catalog.sum(l.debit - l.credit) FILTER (WHERE ${vatInCond}), 0)::text AS vat_input,
      COALESCE(pg_catalog.sum(l.credit - l.debit) FILTER (WHERE ${vatOutCond}), 0)::text AS vat_output
    FROM ludy_finance.journal_entry e
    LEFT JOIN ludy_finance.journal_line l
      ON l.org_id = e.org_id AND l.entry_id = e.id AND l.legal_entity_id = e.legal_entity_id
    WHERE e.org_id = ${ctx.orgId}::uuid
      AND e.legal_entity_id = ${entity}::uuid
      AND ${dateRangeCond}
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_finance.journal_line cl
        WHERE cl.org_id = e.org_id
          AND cl.entry_id = e.id
          AND cl.legal_entity_id = e.legal_entity_id
          AND ${prefixConditionSql(sql.ref('cl.account_code'), map.pnlSummary)}
      )
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_finance.journal_entry orig
        JOIN ludy_finance.journal_line cl
          ON cl.org_id = orig.org_id
          AND cl.entry_id = orig.id
          AND cl.legal_entity_id = orig.legal_entity_id
          AND ${prefixConditionSql(sql.ref('cl.account_code'), map.pnlSummary)}
        WHERE orig.org_id = e.org_id
          AND orig.id = e.reverses_entry_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM ludy_finance.journal_voucher jv
        WHERE jv.org_id = e.org_id
          AND jv.id = e.source_id
          AND e.source_type = 'finance.journal_voucher'
          AND jv.closing_year IS NOT NULL
      )
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_finance.journal_entry orig
        JOIN ludy_finance.journal_voucher jv
          ON jv.org_id = orig.org_id
          AND jv.id = orig.source_id
          AND orig.source_type = 'finance.journal_voucher'
          AND jv.closing_year IS NOT NULL
        WHERE orig.org_id = e.org_id
          AND orig.id = e.reverses_entry_id
      )
    GROUP BY pg_catalog.to_char(e.entry_date, 'YYYY-MM')`.execute(ctx.trx);

  const out = new Map<string, PeriodMovementRow>();
  for (const r of rows) out.set(r.period, r);
  return out;
}

async function readClosingBalances(
  ctx: QueryContext,
  entity: string,
  upToDate: string,
  map: CloseIntelAccountMap,
): Promise<ClosingBalanceRow> {
  const col = sql.ref('l.account_code');
  const cashCond = anyPrefixSql(col, map.cash);
  const bankCond = anyPrefixSql(col, map.bank);
  const arCond = anyPrefixSql(col, map.ar);
  const apCond = anyPrefixSql(col, map.ap);
  const vatInCond = anyPrefixSql(col, map.vatInput);
  const vatOutCond = anyPrefixSql(col, map.vatOutput);
  const pitCond = anyPrefixSql(col, map.pit);
  const citCond = anyPrefixSql(col, map.cit);
  const fctCond = anyPrefixSql(col, map.fct);

  const { rows } = await sql<ClosingBalanceRow>`
    SELECT
      pg_catalog.count(DISTINCT e.id)::text AS entry_count,
      COALESCE(pg_catalog.sum(l.debit - l.credit) FILTER (WHERE ${cashCond}), 0)::text AS cash_closing,
      COALESCE(pg_catalog.sum(l.debit - l.credit) FILTER (WHERE ${bankCond}), 0)::text AS bank_closing,
      COALESCE(pg_catalog.sum(l.debit - l.credit) FILTER (WHERE ${arCond}), 0)::text AS ar_closing,
      COALESCE(pg_catalog.sum(l.credit - l.debit) FILTER (WHERE ${apCond}), 0)::text AS ap_closing,
      COALESCE(pg_catalog.sum(l.debit - l.credit) FILTER (WHERE ${vatInCond}), 0)::text AS vat_input_closing,
      COALESCE(pg_catalog.sum(l.credit - l.debit) FILTER (WHERE ${vatOutCond}), 0)::text AS vat_output_closing,
      COALESCE(pg_catalog.sum(l.credit - l.debit) FILTER (WHERE ${pitCond}), 0)::text AS pit_closing,
      COALESCE(pg_catalog.sum(l.credit - l.debit) FILTER (WHERE ${citCond}), 0)::text AS cit_closing,
      COALESCE(pg_catalog.sum(l.credit - l.debit) FILTER (WHERE ${fctCond}), 0)::text AS fct_closing
    FROM ludy_finance.journal_entry e
    LEFT JOIN ludy_finance.journal_line l
      ON l.org_id = e.org_id AND l.entry_id = e.id AND l.legal_entity_id = e.legal_entity_id
    WHERE e.org_id = ${ctx.orgId}::uuid
      AND e.legal_entity_id = ${entity}::uuid
      AND e.entry_date <= ${upToDate}::date`.execute(ctx.trx);

  return (
    rows[0] ?? {
      entry_count: '0',
      cash_closing: '0',
      bank_closing: '0',
      ar_closing: '0',
      ap_closing: '0',
      vat_input_closing: '0',
      vat_output_closing: '0',
      pit_closing: '0',
      cit_closing: '0',
      fct_closing: '0',
    }
  );
}

interface MonthlyCashFlowRow {
  period: string;
  cash_in: string;
  cash_out: string;
}

async function readMonthlyCashFlows(
  ctx: QueryContext,
  entity: string,
  periods: readonly string[],
  cashPrefixes: readonly string[],
): Promise<Map<string, MonthlyCashFlowRow>> {
  const uniquePeriods = [...new Set(periods)].sort();
  if (uniquePeriods.length === 0 || cashPrefixes.length === 0) return new Map();
  const dateRangeCond = periodRangesSql(sql.ref('e.entry_date'), uniquePeriods);
  const cashCond = anyPrefixSql(sql.ref('l.account_code'), cashPrefixes);

  const { rows } = await sql<MonthlyCashFlowRow>`
    WITH per_entry AS (
      SELECT
        pg_catalog.to_char(e.entry_date, 'YYYY-MM') AS period,
        e.id,
        pg_catalog.sum(l.debit) - pg_catalog.sum(l.credit) AS net
      FROM ludy_finance.journal_entry e
      JOIN ludy_finance.journal_line l
        ON l.org_id = e.org_id AND l.entry_id = e.id AND l.legal_entity_id = e.legal_entity_id
      WHERE e.org_id = ${ctx.orgId}::uuid
        AND e.legal_entity_id = ${entity}::uuid
        AND ${dateRangeCond}
        AND (${cashCond})
        AND e.source_type IS DISTINCT FROM 'finance.opening_balance'
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_entry og
          WHERE og.org_id = e.org_id AND og.id = e.reverses_entry_id
            AND og.source_type = 'finance.opening_balance'
        )
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_entry rv
          WHERE rv.org_id = e.org_id AND rv.reverses_entry_id = e.id
            AND pg_catalog.to_char(rv.entry_date, 'YYYY-MM') = pg_catalog.to_char(e.entry_date, 'YYYY-MM')
        )
        AND NOT (
          e.reverses_entry_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM ludy_finance.journal_entry og
            WHERE og.org_id = e.org_id AND og.id = e.reverses_entry_id
              AND pg_catalog.to_char(og.entry_date, 'YYYY-MM') = pg_catalog.to_char(e.entry_date, 'YYYY-MM')
          )
        )
      GROUP BY pg_catalog.to_char(e.entry_date, 'YYYY-MM'), e.id
    )
    SELECT
      period,
      COALESCE(pg_catalog.sum(net) FILTER (WHERE net > 0), 0)::text AS cash_in,
      COALESCE(pg_catalog.sum(-net) FILTER (WHERE net < 0), 0)::text AS cash_out
    FROM per_entry
    GROUP BY period`.execute(ctx.trx);

  const out = new Map<string, MonthlyCashFlowRow>();
  for (const r of rows) out.set(r.period, r);
  return out;
}

async function readMonthlyClosingBalances(
  ctx: QueryContext,
  entity: string,
  periods: readonly string[],
  map: CloseIntelAccountMap,
): Promise<Map<string, { cash: string; ar: string; ap: string }>> {
  const uniquePeriods = [...new Set(periods)].sort();
  if (uniquePeriods.length === 0) return new Map();
  const col = sql.ref('l.account_code');
  const cashCond = anyPrefixSql(col, map.cash);
  const arCond = anyPrefixSql(col, map.ar);
  const apCond = anyPrefixSql(col, map.ap);
  const maxTo = monthBounds(uniquePeriods[uniquePeriods.length - 1]!).last;

  // Single query returning running closing balances up to each month end in the window.
  const { rows } = await sql<{
    period: string;
    cash_delta: string;
    ar_delta: string;
    ap_delta: string;
  }>`
    SELECT
      CASE
        WHEN e.entry_date < ${monthBounds(uniquePeriods[0]!).from}::date THEN '__opening__'
        ELSE pg_catalog.to_char(e.entry_date, 'YYYY-MM')
      END AS period,
      COALESCE(pg_catalog.sum(l.debit - l.credit) FILTER (WHERE ${cashCond}), 0)::text AS cash_delta,
      COALESCE(pg_catalog.sum(l.debit - l.credit) FILTER (WHERE ${arCond}), 0)::text AS ar_delta,
      COALESCE(pg_catalog.sum(l.credit - l.debit) FILTER (WHERE ${apCond}), 0)::text AS ap_delta
    FROM ludy_finance.journal_entry e
    JOIN ludy_finance.journal_line l
      ON l.org_id = e.org_id AND l.entry_id = e.id AND l.legal_entity_id = e.legal_entity_id
    WHERE e.org_id = ${ctx.orgId}::uuid
      AND e.legal_entity_id = ${entity}::uuid
      AND e.entry_date <= ${maxTo}::date
      AND (${cashCond} OR ${arCond} OR ${apCond})
    GROUP BY 1`.execute(ctx.trx);

  const byBucket = new Map<string, { cash: string; ar: string; ap: string }>();
  for (const r of rows) {
    byBucket.set(r.period, { cash: r.cash_delta, ar: r.ar_delta, ap: r.ap_delta });
  }

  let runCash = money(byBucket.get('__opening__')?.cash ?? '0');
  let runAr = money(byBucket.get('__opening__')?.ar ?? '0');
  let runAp = money(byBucket.get('__opening__')?.ap ?? '0');

  const out = new Map<string, { cash: string; ar: string; ap: string }>();
  for (const p of uniquePeriods) {
    const b = byBucket.get(p);
    if (b) {
      runCash = runCash.plus(money(b.cash));
      runAr = runAr.plus(money(b.ar));
      runAp = runAp.plus(money(b.ap));
    }
    out.set(p, {
      cash: canonical(runCash),
      ar: canonical(runAr),
      ap: canonical(runAp),
    });
  }
  return out;
}

interface MonthlyVatTurnoverRow {
  period: string;
  input: string;
  output: string;
}

// Per-month gross VAT turnover grouped by YYYY-MM:
// - VN regimes mirror ledgerVatTurnover() (vat-ledger-tie.ts), avoiding settlement offset (Dr 3331 / Cr 133),
//   VAT payment (Dr 3331 / Cr 112), and import VAT (33312) distortion.
// - International regimes sum gross input debits and gross output credits across the mapped tax accounts
//   so tax payments (e.g. Dr 2200 / Cr Bank) never appear as negative output VAT or fabricated carry-forward credit.
async function readMonthlyVatTurnover(
  ctx: QueryContext,
  entity: string,
  periods: readonly string[],
  map: CloseIntelAccountMap,
  isVn: boolean,
): Promise<Map<string, { input: string; output: string }>> {
  const uniquePeriods = [...new Set(periods)].sort();
  if (uniquePeriods.length === 0) return new Map();
  const dateRangeCond = periodRangesSql(sql.ref('e.entry_date'), uniquePeriods);
  const { rows } = isVn
    ? await sql<MonthlyVatTurnoverRow>`
        SELECT
          pg_catalog.to_char(e.entry_date, 'YYYY-MM') AS period,
          COALESCE(pg_catalog.sum(CASE WHEN e.source_type = 'finance.purchase_document' THEN l.debit - l.credit ELSE l.debit END) FILTER (WHERE l.account_code LIKE '133%'), 0)::text AS input,
          COALESCE(pg_catalog.sum(CASE WHEN e.source_type = 'finance.purchase_document' THEN l.credit - l.debit ELSE l.credit END) FILTER (WHERE l.account_code LIKE '3331%' AND l.account_code NOT LIKE '33312%'), 0)::text AS output
        FROM ludy_finance.journal_line l
        JOIN ludy_finance.journal_entry e ON e.org_id = l.org_id AND e.id = l.entry_id
        WHERE l.org_id = ${ctx.orgId}::uuid
          AND l.legal_entity_id = ${entity}::uuid
          AND ${dateRangeCond}
          AND (l.account_code LIKE '133%' OR l.account_code LIKE '3331%')
          AND e.reverses_entry_id IS NULL
          AND ${latestRevision('e')}
          AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)
        GROUP BY pg_catalog.to_char(e.entry_date, 'YYYY-MM')`.execute(ctx.trx)
    : await (() => {
        const col = sql.ref('l.account_code');
        const inCond = anyPrefixSql(col, map.vatInput);
        const outCond = anyPrefixSql(col, map.vatOutput);
        return sql<MonthlyVatTurnoverRow>`
          SELECT
            pg_catalog.to_char(e.entry_date, 'YYYY-MM') AS period,
            COALESCE(pg_catalog.sum(l.debit) FILTER (WHERE ${inCond}), 0)::text AS input,
            COALESCE(pg_catalog.sum(l.credit) FILTER (WHERE ${outCond}), 0)::text AS output
          FROM ludy_finance.journal_line l
          JOIN ludy_finance.journal_entry e ON e.org_id = l.org_id AND e.id = l.entry_id
          WHERE l.org_id = ${ctx.orgId}::uuid
            AND l.legal_entity_id = ${entity}::uuid
            AND ${dateRangeCond}
            AND (${inCond} OR ${outCond})
            AND e.reverses_entry_id IS NULL
            AND ${latestRevision('e')}
            AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)
          GROUP BY pg_catalog.to_char(e.entry_date, 'YYYY-MM')`.execute(ctx.trx);
      })();

  const out = new Map<string, { input: string; output: string }>();
  for (const r of rows) {
    out.set(r.period, { input: r.input, output: r.output });
  }
  return out;
}

// Mirrors standingCredits3334() in cit-estimate.ts: counts standing 3334 credits only,
// excluding reversals and prior-year [cit-prior:<year>] true-ups on journal vouchers so payments do not net against accruals.
async function readStandingCredits3334(
  ctx: QueryContext,
  entity: string,
  period: string,
  citPrefixes: readonly string[],
): Promise<string> {
  if (citPrefixes.length === 0) return '0';
  const year = Number(period.slice(0, 4));
  const qBounds = ledgerPeriod(quarterOfMonth(period));
  const endDate = monthBounds(period).last;
  const toDate = endDate < qBounds.to ? endDate : qBounds.to;
  const trueUp = sql<boolean>`(e.source_type = 'finance.journal_voucher' AND coalesce(pg_catalog.substring(e.description, ${CIT_PRIOR_PATTERN}::text)::integer, 2147483647) < ${year}::integer)`;
  const citCond = anyPrefixSql(sql.ref('l.account_code'), citPrefixes);
  const { rows } = await sql<{ credit: string | null }>`
    SELECT pg_catalog.sum(l.credit) FILTER (WHERE NOT ${trueUp})::text AS credit
    FROM ludy_finance.journal_line l
    JOIN ludy_finance.journal_entry e
      ON e.org_id = l.org_id AND e.id = l.entry_id
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.legal_entity_id = ${entity}::uuid
      AND (${citCond})
      AND e.entry_date >= ${qBounds.from}::date
      AND e.entry_date <= ${toDate}::date
      AND e.reverses_entry_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)`.execute(ctx.trx);
  return canonical(money(rows[0]?.credit ?? '0'));
}

async function readFilingStatus(
  ctx: QueryContext,
  entity: string,
  period: string,
): Promise<'not_filed' | 'filed' | 'receipt_stored'> {
  // Scope monthly filing status strictly to periodic VAT returns (month + quarter), never annual returns.
  const periodicPeriods = [period, quarterOfMonth(period)];
  const receipt = await ctx.trx
    .selectFrom('ludy_finance.tax_filing_receipt')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .where('period', 'in', periodicPeriods)
    .where('return_kind', 'in', ['vat_01_gtgt', 'vat_01_cnkd'])
    .limit(1)
    .executeTakeFirst();
  if (receipt) return 'receipt_stored';

  // vat_return_filed is append-only; evaluate only the latest status per period so withdrawn returns count as unfiled.
  const latestReturns = await ctx.trx
    .selectFrom('ludy_finance.vat_return_filed')
    .select(['period', 'status'])
    .distinctOn('period')
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .where('period', 'in', periodicPeriods)
    .orderBy('period')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .execute();
  return latestReturns.some((r) => r.status === 'filed') ? 'filed' : 'not_filed';
}

async function safeCitEstimatePayable(
  ctx: QueryContext,
  entity: string,
  period: string,
  entityKind: 'company' | 'household',
  upToDate: string,
): Promise<string | null> {
  if (entityKind === 'household') return null;
  const year = Number(period.slice(0, 4));
  if (!Number.isInteger(year) || year < CIT_RATE_FIRST_YEAR) return null;
  try {
    const quarter = quarterOfMonth(period);
    const estimate = await financeCitEstimate(ctx, { quarter, legalEntityId: entity }, upToDate);
    // Preserve #13707 empty-org no_data semantics: empty books return estimate.empty === true with 0 estimate.
    if (estimate.empty) return null;
    return positivePayable(estimate.estimateQuarter);
  } catch (err) {
    if (
      err instanceof DomainError &&
      (err.code === 'CIT_YEAR_UNSUPPORTED' ||
        err.code === 'CIT_QUARTER_NOT_STARTED' ||
        err.code === 'CIT_TT58_PERCENTAGE_METHOD')
    ) {
      return null;
    }
    throw err;
  }
}

export async function computeVarianceMemo(
  ctx: QueryContext,
  input: CloseIntelligencePeriodInput,
): Promise<VarianceMemoResult> {
  const entity = await resolveLegalEntity(ctx, input.legalEntityId);
  const bounds = monthBounds(input.period);
  const priorMonth = shiftMonth(input.period, -1);
  const priorYear = shiftMonth(input.period, -12);

  const [currency, effBooks, entityRow] = await Promise.all([
    orgBookCurrency(ctx),
    effectiveBooksRegime(ctx, entity, bounds.last),
    ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['name', 'kind'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', entity)
      .executeTakeFirstOrThrow(),
  ]);
  const map = accountMapFor(effBooks.regime);
  const entityKind: 'company' | 'household' = entityRow.kind === 'household' ? 'household' : 'company';

  // Only compare quarterly CIT estimate against 3334 credits at quarter-end months (03, 06, 09, 12).
  const isQuarterEndMonth = Number(input.period.slice(5, 7)) % 3 === 0;
  const [movements, closing, vatReport, vatTurnover, allBankChecks, citEstimate, citStandingCredit3334] = await Promise.all([
    readPeriodMovements(ctx, entity, [input.period, priorMonth, priorYear], map),
    readClosingBalances(ctx, entity, bounds.last, map),
    loadVatReport(ctx, input.period, entity),
    isInternationalRegime(effBooks.regime)
      ? Promise.resolve(null)
      : ledgerVatTurnover(ctx, entity, bounds.from, bounds.last),
    bankBalanceChecks(ctx, entity, input.period, { diagnose: false }),
    isQuarterEndMonth
      ? safeCitEstimatePayable(ctx, entity, input.period, entityKind, bounds.last)
      : Promise.resolve(null),
    isQuarterEndMonth
      ? readStandingCredits3334(ctx, entity, input.period, map.cit)
      : Promise.resolve(null),
  ]);

  const currMov = movements.get(input.period);
  const prevMov = movements.get(priorMonth);
  const yoyMov = movements.get(priorYear);

  // Only accept bank statements whose latest line falls within the requested month (avoid stale prior-month statements).
  const bankChecks = allBankChecks.filter((c) => c.asOfDate >= bounds.from && c.asOfDate <= bounds.last);

  const hasAnyEntries = Number(closing.entry_count) > 0;
  const hasPeriodEntries = currMov !== undefined && Number(currMov.entry_count) > 0;
  const hasVatReturn =
    vatReport.output.documents.length > 0 ||
    vatReport.input.documents.length > 0 ||
    money(vatReport.carryForward.amount).greaterThan(0);
  const hasVatInputSide = hasVatReturn && vatReport.input.available;
  const hasVatOutputSide = hasVatReturn && vatReport.output.available;
  const hasBankStatement = bankChecks.length > 0;
  const hasPitData = false;
  const hasCitData = citEstimate !== null;
  const hasPriorMonth = prevMov !== undefined && Number(prevMov.entry_count) > 0;
  const hasPriorYear = yoyMov !== undefined && Number(yoyMov.entry_count) > 0;

  let bankStatementEnding: string | null = null;
  let bankLedgerMatchedClosing: string | null = null;
  if (hasBankStatement) {
    let stmtSum = money('0');
    let ledgerSum = money('0');
    for (const c of bankChecks) {
      stmtSum = stmtSum.plus(money(c.statementBalance));
      ledgerSum = ledgerSum.plus(money(c.ledgerBalance));
    }
    bankStatementEnding = canonical(stmtSum);
    bankLedgerMatchedClosing = canonical(ledgerSum);
  } else if (hasAnyEntries) {
    bankLedgerMatchedClosing = canonical(money(closing.bank_closing));
  }

  const netRev = (r: PeriodMovementRow | undefined): string | null =>
    r && Number(r.entry_count) > 0 ? canonical(money(r.revenue).minus(money(r.deductions))) : null;
  const expTotal = (r: PeriodMovementRow | undefined): string | null =>
    r && Number(r.entry_count) > 0 ? canonical(money(r.cogs_expense)) : null;

  // Include ALL rate buckets (including KCT and other) so return sales match total 511/512 - 521 without false variances.
  const revenueVatReturn = hasVatOutputSide
    ? canonical(
        vatReport.output.totals.byRate.reduce((acc, row) => acc.plus(money(row.taxable)), money('0')),
      )
    : null;

  const flux: VarianceMemoFluxInput[] = [];
  if (hasPriorMonth || hasPeriodEntries) {
    flux.push(
      {
        key: 'mom_revenue',
        kind: 'mom',
        labelVi: `Doanh thu thuần MoM (${priorMonth} -> ${input.period})`,
        labelEn: `Net revenue MoM (${priorMonth} -> ${input.period})`,
        baselineAmount: netRev(prevMov),
        currentAmount: netRev(currMov),
      },
      {
        key: 'mom_expense',
        kind: 'mom',
        labelVi: `Giá vốn & chi phí MoM (${priorMonth} -> ${input.period})`,
        labelEn: `COGS & expenses MoM (${priorMonth} -> ${input.period})`,
        baselineAmount: expTotal(prevMov),
        currentAmount: expTotal(currMov),
      },
    );
  }
  if (hasPriorYear) {
    flux.push(
      {
        key: 'yoy_revenue',
        kind: 'yoy',
        labelVi: `Doanh thu thuần YoY (${priorYear} -> ${input.period})`,
        labelEn: `Net revenue YoY (${priorYear} -> ${input.period})`,
        baselineAmount: netRev(yoyMov),
        currentAmount: netRev(currMov),
      },
      {
        key: 'yoy_expense',
        kind: 'yoy',
        labelVi: `Giá vốn & chi phí YoY (${priorYear} -> ${input.period})`,
        labelEn: `COGS & expenses YoY (${priorYear} -> ${input.period})`,
        baselineAmount: expTotal(yoyMov),
        currentAmount: expTotal(currMov),
      },
    );
  }

  return buildVarianceMemo({
    period: input.period,
    legalEntityId: entity,
    currency,
    entityName: entityRow.name,
    sourcesPresent: {
      hasJournalEntries: hasPeriodEntries,
      hasVatReturn: hasVatInputSide || hasVatOutputSide,
      hasBankStatement,
      hasPitData,
      hasCitData,
      citApplicable: isQuarterEndMonth,
      hasPriorMonth,
      hasPriorYear,
    },
    taxGl: {
      inputVatReturn: hasVatInputSide ? canonical(money(vatReport.input.totals.vat)) : null,
      inputVatLedger133: hasPeriodEntries
        ? canonical(money(vatTurnover ? vatTurnover.input : currMov.vat_input))
        : null,
      outputVatReturn: hasVatOutputSide ? canonical(money(vatReport.output.totals.vat)) : null,
      outputVatLedger3331: hasPeriodEntries
        ? canonical(money(vatTurnover ? vatTurnover.output : currMov.vat_output))
        : null,
      revenueVatReturn,
      revenueLedger511: hasPeriodEntries
        ? canonical(money(currMov.revenue).minus(money(currMov.deductions)))
        : null,
      pitWithheldReturn: null,
      pitLedger3335: hasAnyEntries ? canonical(money(closing.pit_closing)) : null,
      citEstimatedPayable: isQuarterEndMonth ? citEstimate : null,
      citLedger3334: isQuarterEndMonth && hasAnyEntries ? citStandingCredit3334 : null,
      bankStatementEnding,
      bankLedger112Closing: bankLedgerMatchedClosing,
      ...(hasBankStatement
        ? {
            bankAccounts: bankChecks.map((c) => ({
              bankAccount: c.bankAccount,
              statementBalance: c.statementBalance,
              ledgerBalance: c.ledgerBalance,
            })),
          }
        : {}),
    },
    flux,
  });
}

export async function computeCashflowTaxTrends(
  ctx: QueryContext,
  input: CloseIntelligenceTrendsInput,
): Promise<CashflowTaxTrendResult> {
  const entity = await resolveLegalEntity(ctx, input.legalEntityId);
  const lookbackMonths: CashflowTaxLookbackMonths = input.lookbackMonths ?? 6;
  const windowPeriods = buildPeriodWindow(input.period, lookbackMonths);
  const bounds = monthBounds(input.period);

  const [currency, effBooks] = await Promise.all([
    orgBookCurrency(ctx),
    effectiveBooksRegime(ctx, entity, bounds.last),
  ]);
  const map = accountMapFor(effBooks.regime);

  const windowStartDate = monthBounds(windowPeriods[0]!).from;
  const isVn = !isInternationalRegime(effBooks.regime);
  const [
    movements,
    cashFlows,
    closingByPeriod,
    monthlyVatTurnover,
    monthlyNotDeductible,
    openingCarryForward,
    openingVatRows,
  ] = await Promise.all([
    readPeriodMovements(ctx, entity, windowPeriods, map),
    readMonthlyCashFlows(ctx, entity, windowPeriods, map.cash),
    readMonthlyClosingBalances(ctx, entity, windowPeriods, map),
    readMonthlyVatTurnover(ctx, entity, windowPeriods, map, isVn),
    isVn ? loadMonthlyNotDeductibleVat(ctx, entity, windowPeriods) : Promise.resolve(null),
    isVn ? loadVatCarryForward(ctx, windowPeriods[0]!, entity) : Promise.resolve(null),
    isVn
      ? sql<MonthlyVatTurnoverRow>`
          SELECT
            pg_catalog.to_char(e.entry_date, 'YYYY-MM') AS period,
            COALESCE(pg_catalog.sum(CASE WHEN e.source_type = 'finance.purchase_document' THEN l.debit - l.credit ELSE l.debit END) FILTER (WHERE l.account_code LIKE '133%'), 0)::text AS input,
            COALESCE(pg_catalog.sum(CASE WHEN e.source_type = 'finance.purchase_document' THEN l.credit - l.debit ELSE l.credit END) FILTER (WHERE l.account_code LIKE '3331%' AND l.account_code NOT LIKE '33312%'), 0)::text AS output
          FROM ludy_finance.journal_line l
          JOIN ludy_finance.journal_entry e ON e.org_id = l.org_id AND e.id = l.entry_id
          WHERE l.org_id = ${ctx.orgId}::uuid
            AND l.legal_entity_id = ${entity}::uuid
            AND e.entry_date < ${windowStartDate}::date
            AND (l.account_code LIKE '133%' OR l.account_code LIKE '3331%')
            AND e.reverses_entry_id IS NULL
            AND ${latestRevision('e')}
            AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)
          GROUP BY pg_catalog.to_char(e.entry_date, 'YYYY-MM')
          ORDER BY 1 ASC`.execute(ctx.trx)
      : Promise.resolve(null),
  ]);

  const notDeductibleByPeriod = monthlyNotDeductible ?? new Map<string, string>();
  const priorVatRows = openingVatRows?.rows ?? [];
  const activePriorPeriods = priorVatRows
    .filter(
      (r) =>
        /^\d{4}-\d{2}$/.test(r.period) &&
        r.period >= '2000-01' &&
        r.period <= '2100-12' &&
        money(r.input).greaterThan(0),
    )
    .map((r) => r.period);
  const priorNotDeductibleByPeriod =
    isVn && activePriorPeriods.length > 0
      ? await loadMonthlyNotDeductibleVat(ctx, entity, activePriorPeriods)
      : new Map<string, string>();

  // Seed opening VAT credit from the greater of filed carry-forward and prior ledger credit
  // rolled month-by-month with the exact same rule as the loop below. When no filed return
  // overrides the balance, changing lookback length (3 vs 6 months) keeps monthly vatPayable
  // consistent.
  const filedCredit =
    openingCarryForward && money(openingCarryForward.amount).greaterThan(0)
      ? money(openingCarryForward.amount)
      : money('0');
  const openLedgerCredit = money(
    rollOpeningVatCredit(
      priorVatRows.map((r) => ({ period: r.period, inputVat: r.input, outputVat: r.output })),
      priorNotDeductibleByPeriod,
    ),
  );
  let runningVatCredit = canonical(
    filedCredit.greaterThan(openLedgerCredit) ? filedCredit : openLedgerCredit,
  );

  const points: CashflowTaxPeriodPointInput[] = windowPeriods.map((period) => {
    const mov = movements.get(period);
    const cf = cashFlows.get(period);
    const cl = closingByPeriod.get(period);
    const vt = monthlyVatTurnover?.get(period);
    const hasEntries = mov !== undefined && Number(mov.entry_count) > 0;
    // Preserve rows returned with cash_in = cash_out = 0 (e.g. internal cash/bank transfers)
    // as observed zero net cashflow rather than missing data, so prior negative streaks break cleanly.
    const hasBank = cf !== undefined;
    const vatIn = hasEntries ? canonical(money(vt?.input ?? '0')) : null;
    const vatOut = hasEntries ? canonical(money(vt?.output ?? '0')) : null;
    const hasVat =
      hasEntries &&
      ((vatIn !== null && !money(vatIn).isZero()) || (vatOut !== null && !money(vatOut).isZero()));
    let vatPayable: string | null = null;
    if (hasVat) {
      // Keep incurred input VAT separate from deductible input VAT so non-deductible purchase invoices
      // (marked not_deductible in input_vat_check) do not reduce vatPayable or inflate carried credit.
      const rolled = rollVatMonth(
        runningVatCredit,
        vatIn ?? '0',
        vatOut ?? '0',
        notDeductibleByPeriod.get(period) ?? '0',
      );
      vatPayable = rolled.vatPayable;
      runningVatCredit = rolled.closingCredit;
    }

    return {
      period,
      hasJournalEntries: hasEntries,
      hasBankFlows: hasBank,
      hasVatActivity: hasVat,
      bankInflow: hasBank ? canonical(money(cf.cash_in)) : null,
      bankOutflow: hasBank ? canonical(money(cf.cash_out)) : null,
      endingCash: hasEntries || hasBank ? (cl?.cash ?? null) : null,
      revenue: hasEntries ? canonical(money(mov.revenue).minus(money(mov.deductions))) : null,
      cogsOrExpense: hasEntries ? canonical(money(mov.cogs_expense)) : null,
      outputVat: hasVat ? vatOut : null,
      inputVat: hasVat ? vatIn : null,
      vatPayable,
      receivablesClosing: hasEntries ? (cl?.ar ?? null) : null,
      payablesClosing: hasEntries ? (cl?.ap ?? null) : null,
    };
  });

  return analyzeCashflowTaxTrends({
    legalEntityId: entity,
    currency,
    endPeriod: input.period,
    lookbackMonths,
    points,
  });
}

export async function computeCloseSummaryDraft(
  ctx: QueryContext,
  input: CloseIntelligencePeriodInput,
): Promise<CloseSummaryDraftResult> {
  const entity = await resolveLegalEntity(ctx, input.legalEntityId);
  const bounds = monthBounds(input.period);

  const [currency, effBooks, entityRow, lockedThrough, filingStatus, audit, vatReport] =
    await Promise.all([
      orgBookCurrency(ctx),
      effectiveBooksRegime(ctx, entity, bounds.last),
      ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['name', 'tax_code', 'kind'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', entity)
        .executeTakeFirstOrThrow(),
      periodLockedThrough(ctx, entity),
      readFilingStatus(ctx, entity, input.period),
      financeTaxRiskAuditPeriod(ctx, { month: input.period, legalEntityId: entity }),
      loadVatReport(ctx, input.period, entity),
    ]);

  const map = accountMapFor(effBooks.regime);
  const entityKind: 'company' | 'household' = entityRow.kind === 'household' ? 'household' : 'company';

  const [movements, closing, citEstimate] = await Promise.all([
    readPeriodMovements(ctx, entity, [input.period], map),
    readClosingBalances(ctx, entity, bounds.last, map),
    safeCitEstimatePayable(ctx, entity, input.period, entityKind, bounds.last),
  ]);

  const currMov = movements.get(input.period);
  const hasEntries = Number(closing.entry_count) > 0;
  const hasPeriodMovements = currMov !== undefined && Number(currMov.entry_count) > 0;
  const effectiveCarriedIn = vatReport.filed ? vatReport.filed.carriedIn : vatReport.carryForward.amount;
  const effectiveDeductible = vatReport.filed ? vatReport.filed.deductible : vatReport.paymentChecks.suggested25;
  const hasVatActivity =
    vatReport.output.documents.length > 0 ||
    vatReport.input.documents.length > 0 ||
    money(effectiveCarriedIn).greaterThan(0) ||
    vatReport.filed !== null;
  const hasData = hasEntries || hasVatActivity || audit.hasData === true;

  const revenueTotal = hasPeriodMovements
    ? canonical(money(currMov.revenue).minus(money(currMov.deductions)))
    : null;
  const otherIncomeTotal = hasPeriodMovements
    ? canonical(money(currMov.other_income))
    : null;
  const cogsOrExpenseTotal = hasPeriodMovements ? canonical(money(currMov.cogs_expense)) : null;
  const interimProfitLoss =
    revenueTotal !== null && cogsOrExpenseTotal !== null
      ? canonical(
          money(revenueTotal)
            .plus(money(otherIncomeTotal ?? '0'))
            .minus(money(cogsOrExpenseTotal)),
        )
      : null;

  const hasReturnBothSides =
    hasVatActivity && vatReport.output.available && vatReport.input.available;
  const outVat = money(vatReport.output.totals.vat);
  const deductible = money(effectiveDeductible);
  const carriedIn = money(effectiveCarriedIn);
  const vatPayable = hasData
    ? computeVatPayable({
        outputVat: vatReport.output.totals.vat,
        inputVat: vatReport.input.totals.vat,
        carriedIn: effectiveCarriedIn,
        deductible: effectiveDeductible,
        ledger3331Balance: closing.vat_output_closing,
        ledger133Balance: closing.vat_input_closing,
        hasReturnActivity: hasReturnBothSides,
      })
    : null;
  const netVatWithDeductible = outVat.minus(deductible).minus(carriedIn);
  const netVatLedger = money(closing.vat_output_closing).minus(money(closing.vat_input_closing));
  // Derive payable and credit from the SAME net (matching VatPayableStrip: filed [22]/[25] take precedence)
  // so both are never positive simultaneously.
  const vatCreditCarriedForward = hasReturnBothSides
    ? canonical(netVatWithDeductible.lessThan(0) ? netVatWithDeductible.abs() : money('0'))
    : hasData
      ? canonical(netVatLedger.lessThan(0) ? netVatLedger.abs() : money('0'))
      : null;

  const pitPayable = hasEntries ? positivePayable(closing.pit_closing) : null;
  const citPayable =
    citEstimate !== null
      ? canonical(
          money(citEstimate).greaterThan(money(positivePayable(closing.cit_closing)))
            ? money(citEstimate)
            : money(positivePayable(closing.cit_closing)),
        )
      : hasEntries
        ? positivePayable(closing.cit_closing)
        : null;
  const fctPayable = hasEntries ? positivePayable(closing.fct_closing) : null;

  let totalTaxPayable: string | null = null;
  if (hasData) {
    totalTaxPayable = canonical(
      money(vatPayable ?? '0')
        .plus(money(pitPayable ?? '0'))
        .plus(money(citPayable ?? '0'))
        .plus(money(fctPayable ?? '0')),
    );
  }

  const missingSources: CloseSummaryMissingSource[] = [];
  if (hasData && !hasPeriodMovements) {
    missingSources.push({
      code: 'missing_period_entries',
      labelVi: 'Bút toán trong kỳ',
      labelEn: 'Period journal entries',
      messageVi: 'Chưa có bút toán doanh thu/chi phí phát sinh trong tháng này.',
      messageEn: 'No revenue or expense journal entries posted in this month.',
    });
  }
  if (hasData && !hasVatActivity) {
    missingSources.push({
      code: 'missing_vat_return',
      labelVi: 'Tờ khai thuế GTGT',
      labelEn: 'VAT return activity',
      messageVi: 'Chưa có hóa đơn GTGT đầu ra/đầu vào trong kỳ.',
      messageEn: 'No output or input VAT invoices recorded for this period.',
    });
  }

  const internalWarningsVi: string[] = [];
  const internalWarningsEn: string[] = [];
  if (audit.counts.hardBlockers > 0) {
    internalWarningsVi.push(`Nội bộ: còn ${audit.counts.hardBlockers} cảnh báo chặn đối chiếu chưa xử lý.`);
    internalWarningsEn.push(`Internal: ${audit.counts.hardBlockers} unresolved hard blockers in cross-audit.`);
  }
  if (!lockCovers(lockedThrough, bounds)) {
    internalWarningsVi.push(`Nội bộ: kỳ ${input.period} chưa được khóa sổ trước khi gửi.`);
    internalWarningsEn.push(`Internal: period ${input.period} is still unlocked.`);
  }

  return buildCloseSummaryDraft({
    legalEntityId: entity,
    period: input.period,
    currency,
    companyName: entityRow.name,
    taxCode: entityRow.tax_code,
    regimeLabel: effBooks.regime.toUpperCase(),
    hasData,
    financials: {
      revenueTotal,
      otherIncomeTotal,
      cogsOrExpenseTotal,
      interimProfitLoss,
      vatPayable,
      vatCreditCarriedForward,
      pitPayable,
      citPayable,
      fctPayable,
      totalTaxPayable,
    },
    review: {
      periodLocked: lockCovers(lockedThrough, bounds),
      riskBand: hasData ? audit.riskBand : 'no_data',
      hardBlockers: audit.counts.hardBlockers,
      highCount: audit.counts.high,
      mediumCount: audit.counts.medium,
      filingStatus,
    },
    missingSources,
    internalWarningsVi,
    internalWarningsEn,
  });
}

export const financeVarianceMemoQuery = defineQuery({
  name: 'finance.close_intelligence.variance_memo',
  input: zCloseIntelligencePeriodInput,
  access: ALL,
  handler: (ctx, input): Promise<VarianceMemoResult> => computeVarianceMemo(ctx, input),
});

export const financeCashflowTaxTrendsQuery = defineQuery({
  name: 'finance.close_intelligence.cashflow_tax_trends',
  input: zCloseIntelligenceTrendsInput,
  access: ALL,
  handler: (ctx, input): Promise<CashflowTaxTrendResult> => computeCashflowTaxTrends(ctx, input),
});

export const financeCloseSummaryDraftQuery = defineQuery({
  name: 'finance.close_intelligence.close_summary_draft',
  input: zCloseIntelligencePeriodInput,
  access: ALL,
  handler: (ctx, input): Promise<CloseSummaryDraftResult> => computeCloseSummaryDraft(ctx, input),
});

export const closeIntelligenceQueries = [
  financeVarianceMemoQuery,
  financeCashflowTaxTrendsQuery,
  financeCloseSummaryDraftQuery,
] as const;
