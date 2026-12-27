// Financial statements for a month, quarter or year (issue #154, backlog M2-10): B01-DNN (statement of financial
// position) at the period's last day and B02-DNN (income statement) for the period, read with the DRAFT line codes
// and account mapping of domain/tt133-reports.ts, which an accountant has not verified yet. The screen and the
// workbook say so; until then the statements help the accountant check the books, not file them.
//
// finance.statements.period answers both for the screen; the Excel export (GET /api/export/statements.xlsx) reads the
// same query and records its download with finance.statements.export, like the other exports.
//
// Next to the period, the screen and the workbook carry the comparison columns (#2090): B01's start of year (its
// balances at the end of the previous year) and B02 for the same period of the previous year and, for a month or a
// quarter, for the period right before it (domain/statement-comparison.ts). They are read in the same statement as the
// period's own balances and only add what a column shows: the line amounts by code.
//
// The pure builders take entries with lines. Balances are summed in SQL instead, one row per account, party and
// reversal (and, for B02, only the period's entries without a line on 911, the year-end closing account), and each row
// is handed over as one entry: the builders only ever add lines up, so the sums are the same and no line limit is
// needed however long the history is.
import { sql, type RawBuilder, type SelectQueryBuilder } from 'kysely';
import { z } from 'zod';
import type { Database, MemberRole } from '@ludy/db';
import {
  STATEMENT_DRILLDOWN_LIMIT_DEFAULT,
  STATEMENT_DRILLDOWN_LIMIT_MAX,
  STATEMENT_DRILLDOWN_MAX_SPAN_DAYS,
  isInternationalRegime,
  zCashBasisPnlInput,
  zId,
  zLedgerPeriod,
  zStatementLineDrilldownInput,
  type AccountingRegime,
  type CashBasisPnl,
  type InternationalAccountingRegime,
  type InternationalStatementsPayload,
  type IntlReportLineOut,
  type StatementLineDrilldown,
  type StatementLineDrilldownAccount,
  type StatementLineDrilldownVoucher,
  type StatementsVariance,
  type VoucherType,
} from '@ludy/kernel-contract';
import { money, type DecimalValue } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { chartAccounts, mergeChart, type OrgAccountRow, type Tt133AccountRow } from './accounts.ts';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { orgBookCurrency } from './book-currency.ts';
import type { BookExportUnit } from './book-export-chrome.ts';
import { readFiscalYearEndMonth } from './fiscal-year.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { accountFor } from './domain/account-map.ts';
import {
  B03_DIRECT_LINES,
  buildB03Direct,
  classifyB03EntryContributions,
  type B03DirectCode,
  type B03DirectReport,
  type CashFlowEntry,
} from './domain/b03-cash-flow.ts';
import { buildB09Notes, type B09NotesReport, type B09PartyInfo, type B09RawRow } from './domain/b09-notes.ts';
import { buildAccrualToCashBridge, buildCashBasisPnl } from './domain/cash-basis-pnl.ts';
import { VOUCHER_SOURCE } from './domain/cash-voucher.ts';
import {
  buildInternationalBalanceSheet,
  buildInternationalCashFlowDirect,
  buildInternationalIncomeStatement,
  resolveInternationalStatementLine,
  trialBalanceFromEntries,
  type InternationalBalanceSheet,
  type InternationalCashFlowDirect,
  type InternationalIncomeStatement,
  type IntlCashFlowEntry,
  type IntlReportLine,
  type IntlReportSection,
} from './domain/intl-reports.ts';
import { ledgerPeriod, trialBalance, type LedgerPeriod, type PeriodLine, type TrialBalance } from './domain/ledger-reports.ts';
import { canonical, parseDecimal } from './domain/money.ts';
import { comparisonPlan, type ComparisonPlan } from './domain/statement-comparison.ts';
import {
  buildStatementsVariance,
  collectDisjointPrefixes,
  computeLineVariance,
  drilldownSourceKind,
  evaluateRulesByAccount,
  expandStatementLineRules,
  formatDrilldownVoucherLabel,
  sanitizeDrilldownDescription,
  type ExpandedAccountRule,
  type RawAccountBalanceRow,
} from './domain/statement-variance.ts';
import { CLOSING_ACCOUNT, buildB01, buildB02, type ReportEntry, type ReportLine, type ReportLineDef, type UnmappedBalance } from './domain/tt133-reports.ts';
import { b01For, b02LinesFor, B02_ROLES, type StatementsRegime } from './domain/tt99-reports.ts';
import { effectiveBooksRegime, hasMixedChartSpans, statementsBooks } from './statements-regime.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

// The statements of one legal entity (#1280): legalEntityId as in zLegalEntityChoice.
export const zStatementsInput = z.object({ period: zLedgerPeriod, legalEntityId: zId.optional() });

export interface UnmappedRow {
  accountCode: string;
  accountName: string | null;
  partyName: string | null;
  // Debit minus credit.
  amount: string;
}

// A line of a statement; `total` marks the lines that add up earlier ones (printed bold on the form).
export interface StatementLine extends ReportLine {
  total: boolean;
}

export interface B03Statement extends B03DirectReport {
  from: string;
  to: string;
  lastYear: { period: string; from: string; to: string; amounts: ColumnAmounts } | null;
}

// What financialStatements() reads, and what the HTKK export builds on (statements-htkk.ts).
export interface StatementsBody {
  legalEntityId?: string;
  period: LedgerPeriod;
  // The chart the income statement is read under (the entity's books on the period's last day; TT133 when left out) and whether a part of it was booked under another chart (#5187). B01 keeps the TT133 layout
  // under both until the TT99 B01-DN map exists (#5204).
  regime?: AccountingRegime;
  mixedCharts?: boolean;
  currency?: string;
  unit?: BookExportUnit;
  b01: { asOf: string; lines: StatementLine[]; unmapped: UnmappedRow[]; balanced: boolean };
  b02: { from: string; to: string; lines: StatementLine[]; unmapped: UnmappedRow[] };
  b03?: B03Statement;
  b09?: B09NotesReport;
  international?: InternationalStatementsPayload;
}

// The line amounts of one column, by line code; a code the column's period has no entries for reads 0, never absent.
export type ColumnAmounts = Record<string, string>;

// B02 for another period, shown beside the period's own. `unmapped` counts the balances of that period no line reads
// (the column is then incomplete), as the period's own `unmapped` list does for its statement.
export interface ComparedPeriod {
  period: string;
  from: string;
  to: string;
  amounts: ColumnAmounts;
  unmapped: number;
}

export interface StatementsComparison {
  // B01 at the end of the previous year (`asOf`); null before 2000, where there is no previous year. `balanced` and
  // `unmapped` are B01's own two warnings for that date: a start of year that does not balance or is incomplete must
  // not read as a clean comparison.
  startOfYear: { asOf: string; amounts: ColumnAmounts; balanced: boolean; unmapped: number } | null;
  // B02 for the same period of the previous year (a year: the previous year); null before 2000.
  lastYear: ComparedPeriod | null;
  // B02 for the month or quarter right before; null for a year, whose previous year is `lastYear`.
  previous: ComparedPeriod | null;
}

// The statements the screen and the workbook show: the period's own, the comparison columns, and comparative variance metadata (#10958).
export interface FinancialStatements extends StatementsBody {
  comparison: StatementsComparison;
  variance?: StatementsVariance;
}

function withTotals(lines: ReportLine[], defs: readonly ReportLineDef[]): StatementLine[] {
  const totals = new Set(defs.filter((d) => d.formula).map((d) => d.code));
  return lines.map((line) => ({ ...line, total: totals.has(line.code) }));
}

export interface BalanceRow {
  account_code: string;
  party_id: string | null;
  reversal: boolean;
  debit: string | null;
  credit: string | null;
  touches_521?: boolean;
}

// Each summed row as one entry of the legal entity dated `date` (inside the range the builder reads).
// When `touches_521` is set on a non-521 row (TT99 B02 closing entries Dr 511 / Cr 521), attach a
// zero-amount 521 marker line so buildB02's skipEntriesTouching(['521']) rule excludes 511 debits
// from 521-touching entries identically to finance.statement.line_drilldown.
export function asEntries(rows: BalanceRow[], date: string, legalEntityId: string, bookCurrency = 'VND'): ReportEntry[] {
  return rows.map((r) => {
    const line = { accountCode: r.account_code, partyId: r.party_id, debit: r.debit ?? '0', credit: r.credit ?? '0' };
    return {
      legalEntityId,
      entryDate: date,
      currency: bookCurrency,
      reversal: r.reversal,
      lines:
        r.touches_521 && !r.account_code.startsWith('521')
          ? [line, { accountCode: '521', partyId: null, debit: '0', credit: '0' }]
          : [line],
    };
  });
}

export type BalancesQueryBuilder = SelectQueryBuilder<Database & { l: BalanceRow }, 'l', BalanceRow>;

type BalanceBranch = SelectQueryBuilder<Database, never, BalanceRow>;

function monthBounds(isoDate: string): { monthStart: string; isMonthEnd: boolean } {
  const year = Number(isoDate.slice(0, 4));
  const month = Number(isoDate.slice(5, 7));
  const day = Number(isoDate.slice(8, 10));
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return {
    monthStart: `${isoDate.slice(0, 7)}-01`,
    isMonthEnd: day === lastDay,
  };
}

function partitionAccountPrefixes(
  prefixes?: readonly string[],
  partyPrefixes: readonly [string, string] = ['131', '331'],
): {
  nonParty: { include: string[] | null; excludeParty: boolean };
  party: string[];
} {
  const [arPrefix, apPrefix] = partyPrefixes;
  if (!prefixes) {
    return { nonParty: { include: null, excludeParty: true }, party: [arPrefix, apPrefix] };
  }
  const nonPartyInclude: string[] = [];
  let excludeParty = false;
  const partySet = new Set<string>();
  for (const p of prefixes) {
    if (p.startsWith(arPrefix) || p.startsWith(apPrefix)) {
      partySet.add(p);
    } else if (arPrefix.startsWith(p) || apPrefix.startsWith(p)) {
      nonPartyInclude.push(p);
      excludeParty = true;
      if (arPrefix.startsWith(p)) partySet.add(arPrefix);
      if (apPrefix.startsWith(p)) partySet.add(apPrefix);
    } else {
      nonPartyInclude.push(p);
    }
  }
  const sortedParty = [...partySet].sort((a, b) => a.length - b.length || a.localeCompare(b));
  const disjointParty: string[] = [];
  for (const p of sortedParty) {
    if (!disjointParty.some((existing) => p.startsWith(existing))) disjointParty.push(p);
  }
  return { nonParty: { include: nonPartyInclude, excludeParty }, party: disjointParty };
}

// The debits and credits of the legal entity's entries in [from, to] (from null: since the first entry), per account,
// party and reversal. A line of a party marked as a duplicate (#887) counts under the party kept, as the trial balance and the aging read it (#6878), so a customer's invoices on the duplicate and receipts on the kept party
// net out instead of showing as a receivable and an advance side by side. `withoutClosing` leaves out every entry that has a line on the year-end closing account.
// When `from === null && !withoutClosing` (as-of balance reads), non-AR/AP accounts read completed months from `period_balance_delta` (plus the partial current month from `journal_line` when `to` is mid-month),
// while each AR/AP prefix reads `journal_line` in its own UNION ALL branch (enabling Index Only Scan on `journal_line_entity_acct_pat_idx`), all inside one subquery so READ COMMITTED snapshot consistency (#365) is preserved.
export function balances(
  ctx: QueryContext,
  legalEntityId: string,
  from: string | null,
  to: string,
  withoutClosing: boolean,
  accountPrefixes?: readonly string[],
  excludeEntryTouchingPrefixes?: readonly string[],
  regime?: AccountingRegime,
): BalancesQueryBuilder {
  const isIntl = regime !== undefined && isInternationalRegime(regime);
  const partyPrefixes: readonly [string, string] = isIntl
    ? [accountFor(regime, 'accounts_receivable'), accountFor(regime, 'accounts_payable')]
    : ['131', '331'];
  const closingAccount = isIntl ? accountFor(regime, 'pnl_summary') : CLOSING_ACCOUNT;

  if (from === null && !withoutClosing && !(excludeEntryTouchingPrefixes && excludeEntryTouchingPrefixes.length > 0)) {
    const { monthStart, isMonthEnd } = monthBounds(to);
    const { nonParty, party } = partitionAccountPrefixes(accountPrefixes, partyPrefixes);
    const branches: BalanceBranch[] = [];

    if (nonParty.include === null || nonParty.include.length > 0) {
      let deltaQuery = ctx.trx
        .selectFrom('ludy_finance.period_balance_delta as d')
        .select('d.account_code')
        .select((eb) => [
          sql<string | null>`NULL::uuid`.as('party_id'),
          sql<boolean>`false`.as('reversal'),
          eb.fn.sum<string | null>('d.debit').as('debit'),
          eb.fn.sum<string | null>('d.credit').as('credit'),
        ])
        .where('d.org_id', '=', ctx.orgId)
        .where('d.legal_entity_id', '=', legalEntityId)
        .where('d.period_month', isMonthEnd ? '<=' : '<', monthStart);

      if (nonParty.include !== null) {
        const prefixes = nonParty.include;
        deltaQuery = deltaQuery.where((eb) => eb.or(prefixes.map((prefix) => prefixConditionSql(sql.ref('d.account_code'), prefix))));
      }
      if (nonParty.excludeParty) {
        deltaQuery = deltaQuery
          .where(sql<boolean>`NOT (${prefixConditionSql(sql.ref('d.account_code'), partyPrefixes[0])})`)
          .where(sql<boolean>`NOT (${prefixConditionSql(sql.ref('d.account_code'), partyPrefixes[1])})`);
      }
      branches.push(deltaQuery.groupBy('d.account_code') as unknown as BalanceBranch);

      if (!isMonthEnd) {
        let partialQuery = ctx.trx
          .selectFrom('ludy_finance.journal_entry as j')
          .innerJoin('ludy_finance.journal_line as jl', (join) => join.onRef('jl.org_id', '=', 'j.org_id').onRef('jl.entry_id', '=', 'j.id'))
          .select('jl.account_code')
          .select((eb) => [
            sql<string | null>`NULL::uuid`.as('party_id'),
            sql<boolean>`false`.as('reversal'),
            eb.fn.sum<string | null>('jl.debit').as('debit'),
            eb.fn.sum<string | null>('jl.credit').as('credit'),
          ])
          .where('j.org_id', '=', ctx.orgId)
          .where('j.legal_entity_id', '=', legalEntityId)
          .where('j.entry_date', '>=', monthStart)
          .where('j.entry_date', '<=', to)
          .where('jl.org_id', '=', ctx.orgId)
          .where('jl.legal_entity_id', '=', legalEntityId);

        if (nonParty.include !== null) {
          const prefixes = nonParty.include;
          partialQuery = partialQuery.where((eb) => eb.or(prefixes.map((prefix) => prefixConditionSql(sql.ref('jl.account_code'), prefix))));
        }
        if (nonParty.excludeParty) {
          partialQuery = partialQuery
            .where(sql<boolean>`NOT (${prefixConditionSql(sql.ref('jl.account_code'), partyPrefixes[0])})`)
            .where(sql<boolean>`NOT (${prefixConditionSql(sql.ref('jl.account_code'), partyPrefixes[1])})`);
        }
        branches.push(partialQuery.groupBy('jl.account_code') as unknown as BalanceBranch);
      }
    }

    for (const prefix of party) {
      const kept = sql<string | null>`COALESCE(dp.duplicate_of, jl.party_id)`;
      const partyQuery = ctx.trx
        .selectFrom('ludy_finance.journal_line as jl')
        .innerJoin('ludy_finance.journal_entry as j', (join) => join.onRef('j.org_id', '=', 'jl.org_id').onRef('j.id', '=', 'jl.entry_id'))
        .leftJoin('ludy_kernel.party as dp', (join) => join.onRef('dp.org_id', '=', 'jl.org_id').onRef('dp.id', '=', 'jl.party_id'))
        .select('jl.account_code')
        .select(kept.as('party_id'))
        .select((eb) => [
          sql<boolean>`j.reverses_entry_id IS NOT NULL`.as('reversal'),
          eb.fn.sum<string | null>('jl.debit').as('debit'),
          eb.fn.sum<string | null>('jl.credit').as('credit'),
        ])
        .where('jl.org_id', '=', ctx.orgId)
        .where('jl.legal_entity_id', '=', legalEntityId)
        .where(prefixConditionSql(sql.ref('jl.account_code'), prefix))
        .where('j.org_id', '=', ctx.orgId)
        .where('j.legal_entity_id', '=', legalEntityId)
        .where('j.entry_date', '<=', to)
        .groupBy(['jl.account_code', kept, sql`j.reverses_entry_id IS NOT NULL`]);
      branches.push(partyQuery as unknown as BalanceBranch);
    }

    if (branches.length === 0) {
      return ctx.trx
        .selectFrom(
          sql<BalanceRow>`(SELECT NULL::text AS account_code, NULL::uuid AS party_id, false AS reversal, '0'::numeric AS debit, '0'::numeric AS credit WHERE false)`.as('l'),
        )
        .select(['l.account_code', 'l.party_id', 'l.reversal', 'l.debit', 'l.credit']) as unknown as BalancesQueryBuilder;
    }

    let combined = branches[0]!;
    for (let i = 1; i < branches.length; i++) {
      combined = combined.unionAll(branches[i]!);
    }
    return ctx.trx
      .selectFrom(combined.as('l'))
      .select(['l.account_code', 'l.party_id', 'l.reversal', 'l.debit', 'l.credit']) as unknown as BalancesQueryBuilder;
  }

  const kept = sql<string | null>`COALESCE(dp.duplicate_of, l.party_id)`;
  let query = ctx.trx
    .selectFrom('ludy_finance.journal_line as l')
    .innerJoin('ludy_finance.journal_entry as j', (join) => join.onRef('j.org_id', '=', 'l.org_id').onRef('j.id', '=', 'l.entry_id'))
    .leftJoin('ludy_kernel.party as dp', (join) => join.onRef('dp.org_id', '=', 'l.org_id').onRef('dp.id', '=', 'l.party_id'))
    .select('l.account_code')
    .select(kept.as('party_id'))
    .select((eb) => [
      sql<boolean>`j.reverses_entry_id IS NOT NULL`.as('reversal'),
      eb.fn.sum<string | null>('l.debit').as('debit'),
      eb.fn.sum<string | null>('l.credit').as('credit'),
    ])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.legal_entity_id', '=', legalEntityId)
    .where('j.org_id', '=', ctx.orgId)
    .where('j.legal_entity_id', '=', legalEntityId)
    .where('j.entry_date', '<=', to);
  if (from !== null) query = query.where('j.entry_date', '>=', from);
  if (accountPrefixes && accountPrefixes.length > 0) {
    query = query.where((eb) => eb.or(accountPrefixes.map((prefix) => prefixConditionSql(sql.ref('l.account_code'), prefix))));
  }
  if (withoutClosing) {
    query = query.where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('ludy_finance.journal_line as c')
            .select(sql<number>`1`.as('one'))
            .whereRef('c.org_id', '=', 'j.org_id')
            .whereRef('c.legal_entity_id', '=', 'j.legal_entity_id')
            .whereRef('c.entry_id', '=', 'j.id')
            .where(prefixConditionSql(sql.ref('c.account_code'), closingAccount)),
        ),
      ),
    );
  }
  if (excludeEntryTouchingPrefixes && excludeEntryTouchingPrefixes.length > 0) {
    query = query.where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('ludy_finance.journal_line as sk')
            .select(sql<number>`1`.as('one'))
            .whereRef('sk.org_id', '=', 'j.org_id')
            .whereRef('sk.legal_entity_id', '=', 'j.legal_entity_id')
            .whereRef('sk.entry_id', '=', 'j.id')
            .where((eb) => eb.or(excludeEntryTouchingPrefixes.map((p) => prefixConditionSql(sql.ref('sk.account_code'), p)))),
        ),
      ),
    );
  }
  return query.groupBy(['l.account_code', kept, sql`j.reverses_entry_id IS NOT NULL`]) as unknown as BalancesQueryBuilder;
}

type Part = 'b01' | 'b02' | 'start' | 'last_year' | 'previous';
export type RawCashLine = [string, boolean, string, string, string, boolean?];
type RawB09Row = { account_code: string; party_id: string | null; debit: string | null; credit: string | null };
type RawB09Party = { id: string; name: string; tax_code: string | null };

interface SnapshotResult {
  split: Record<Part, BalanceRow[]>;
  cashOpening: string;
  cashLines: RawCashLine[];
  lastYearCashOpening: string;
  lastYearCashLines: RawCashLine[];
  b09Opening: B09RawRow[];
  b09Movements: B09RawRow[];
  b09Parties: Map<string, B09PartyInfo>;
}

const emptySplit = (): Record<Part, BalanceRow[]> => ({ b01: [], b02: [], start: [], last_year: [], previous: [] });

export function groupCashEntries(raw: ReadonlyArray<RawCashLine>): IntlCashFlowEntry[] {
  const byId = new Map<string, { entryId: string; reversal: boolean; fxRevaluation?: boolean; lines: CashFlowEntry['lines'][number][] }>();
  for (const [entryId, reversal, accountCode, debit, credit, fxRevaluation] of raw) {
    let entry = byId.get(entryId);
    if (!entry) {
      entry = { entryId, reversal, ...(fxRevaluation ? { fxRevaluation: true } : {}), lines: [] };
      byId.set(entryId, entry);
    }
    entry.lines.push({ accountCode, debit, credit });
  }
  return [...byId.values()];
}

const isOpeningEntrySql = sql<boolean>`(
  j.source_type = 'finance.opening_balance'
  OR EXISTS (
    SELECT 1 FROM ludy_finance.journal_entry og
    WHERE og.org_id = j.org_id AND og.id = j.reverses_entry_id AND og.source_type = 'finance.opening_balance'
  )
)`;

const b09RowsQuery = (ctx: QueryContext, legalEntityId: string, from: string, to: string, mode: 'opening' | 'movements') => {
  const partyExpr = sql<string | null>`CASE WHEN l.account_code LIKE '131%' OR l.account_code LIKE '331%' THEN COALESCE(dp.duplicate_of, l.party_id) ELSE NULL END`;
  let q = ctx.trx
    .selectFrom('ludy_finance.journal_line as l')
    .innerJoin('ludy_finance.journal_entry as j', (join) => join.onRef('j.org_id', '=', 'l.org_id').onRef('j.id', '=', 'l.entry_id'))
    .leftJoin('ludy_kernel.party as dp', (join) => join.onRef('dp.org_id', '=', 'l.org_id').onRef('dp.id', '=', 'l.party_id'))
    .select('l.account_code')
    .select(partyExpr.as('party_id'))
    .select((eb) => [eb.fn.sum<string>('l.debit').as('debit'), eb.fn.sum<string>('l.credit').as('credit')])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.legal_entity_id', '=', legalEntityId);
  if (mode === 'opening') {
    q = q.where((eb) =>
      eb.or([
        eb('j.entry_date', '<', from),
        eb.and([eb('j.entry_date', '>=', from), eb('j.entry_date', '<=', to), isOpeningEntrySql]),
      ]),
    );
  } else {
    q = q.where('j.entry_date', '>=', from).where('j.entry_date', '<=', to).where(sql<boolean>`NOT ${isOpeningEntrySql}`);
  }
  return q.groupBy(['l.account_code', partyExpr]);
};

const cashOpeningSql = (
  ctx: QueryContext,
  legalEntityId: string,
  from: string,
  to: string,
  cashPrefixes: readonly string[] = ['111', '112'],
) => sql<string>`(
  SELECT COALESCE(pg_catalog.sum(l.debit - l.credit), 0)::text
  FROM ludy_finance.journal_line l
  JOIN ludy_finance.journal_entry j ON j.org_id = l.org_id AND j.id = l.entry_id
  WHERE l.org_id = ${ctx.orgId}
    AND l.legal_entity_id = ${legalEntityId}
    AND (
      j.entry_date < ${from}::date
      OR (j.entry_date >= ${from}::date AND j.entry_date <= ${to}::date AND ${isOpeningEntrySql})
    )
    AND ${prefixDisjunctionSql(sql.ref('l.account_code'), cashPrefixes)}
)`;

export const cashEntriesSql = (
  ctx: QueryContext,
  legalEntityId: string,
  from: string,
  to: string,
  cashPrefixes: readonly string[] = ['111', '112'],
) => sql<RawCashLine[]>`(
  SELECT COALESCE(json_agg(json_build_array(r.entry_id, r.reversal, r.account_code, r.debit, r.credit, r.fx_revaluation) ORDER BY r.entry_id, r.line_no), '[]'::json)
  FROM (
    SELECT j.id::text AS entry_id, (j.reverses_entry_id IS NOT NULL) AS reversal, (j.source_type = 'finance.fx_revaluation') AS fx_revaluation, l.line_no, l.account_code, l.debit::text AS debit, l.credit::text AS credit
    FROM ludy_finance.journal_entry j
    JOIN ludy_finance.journal_line l ON l.org_id = j.org_id AND l.entry_id = j.id
    WHERE j.org_id = ${ctx.orgId}
      AND j.legal_entity_id = ${legalEntityId}
      AND j.entry_date >= ${from}::date
      AND j.entry_date <= ${to}::date
      AND NOT ${isOpeningEntrySql}
      AND EXISTS (
        SELECT 1 FROM ludy_finance.journal_line l2
        WHERE l2.org_id = j.org_id AND l2.entry_id = j.id
          AND ${prefixDisjunctionSql(sql.ref('l2.account_code'), cashPrefixes)}
      )
      AND EXISTS (
        SELECT 1 FROM ludy_finance.journal_line l3
        WHERE l3.org_id = j.org_id AND l3.entry_id = j.id
          AND NOT ${prefixDisjunctionSql(sql.ref('l3.account_code'), cashPrefixes)}
      )
  ) AS r
)`;

type SnapshotBalanceRow = BalanceRow & { touches_521: boolean };
type SnapshotBalancesQueryBuilder = SelectQueryBuilder<Database & { l: SnapshotBalanceRow }, 'l', SnapshotBalanceRow>;

function withFalseTouches521(qb: BalancesQueryBuilder): SnapshotBalancesQueryBuilder {
  return qb.select(sql<boolean>`false`.as('touches_521')) as unknown as SnapshotBalancesQueryBuilder;
}

function b02SnapshotBalances(
  ctx: QueryContext,
  legalEntityId: string,
  from: string,
  to: string,
  tagTouches521: boolean,
  regime?: AccountingRegime,
): SnapshotBalancesQueryBuilder {
  if (!tagTouches521) {
    return withFalseTouches521(balances(ctx, legalEntityId, from, to, true, undefined, undefined, regime));
  }
  const kept = sql<string | null>`COALESCE(dp.duplicate_of, l.party_id)`;
  const touches521 = sql<boolean>`CASE WHEN ${prefixConditionSql(sql.ref('l.account_code'), '511')} THEN EXISTS (
    SELECT 1 FROM ludy_finance.journal_line AS sk
    WHERE sk.org_id = j.org_id
      AND sk.legal_entity_id = j.legal_entity_id
      AND sk.entry_id = j.id
      AND ${prefixConditionSql(sql.ref('sk.account_code'), '521')}
  ) ELSE false END`;
  return ctx.trx
    .selectFrom('ludy_finance.journal_line as l')
    .innerJoin('ludy_finance.journal_entry as j', (join) => join.onRef('j.org_id', '=', 'l.org_id').onRef('j.id', '=', 'l.entry_id'))
    .leftJoin('ludy_kernel.party as dp', (join) => join.onRef('dp.org_id', '=', 'l.org_id').onRef('dp.id', '=', 'l.party_id'))
    .select('l.account_code')
    .select(kept.as('party_id'))
    .select((eb) => [
      sql<boolean>`j.reverses_entry_id IS NOT NULL`.as('reversal'),
      eb.fn.sum<string | null>('l.debit').as('debit'),
      eb.fn.sum<string | null>('l.credit').as('credit'),
      touches521.as('touches_521'),
    ])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.legal_entity_id', '=', legalEntityId)
    .where('j.org_id', '=', ctx.orgId)
    .where('j.legal_entity_id', '=', legalEntityId)
    .where('j.entry_date', '>=', from)
    .where('j.entry_date', '<=', to)
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('ludy_finance.journal_line as c')
            .select(sql<number>`1`.as('one'))
            .whereRef('c.org_id', '=', 'j.org_id')
            .whereRef('c.entry_id', '=', 'j.id')
            .where('c.account_code', 'like', `${CLOSING_ACCOUNT}%`),
        ),
      ),
    )
    .groupBy(['l.account_code', kept, sql`j.reverses_entry_id IS NOT NULL`, touches521]) as unknown as SnapshotBalancesQueryBuilder;
}

// All journal reads for B01, B02, comparison columns, B03-DNN, and B09-DNN in ONE statement (#365), so every
// statement sees the exact same entries even in the query's READ COMMITTED transaction.
async function statementSnapshot(
  ctx: QueryContext,
  period: LedgerPeriod,
  legalEntityId: string,
  plan: ComparisonPlan | null,
  options: { includeB03: boolean; includeB09: boolean; regime: AccountingRegime },
): Promise<SnapshotResult> {
  const tagTouches521 = options.regime === 'tt99';
  const cashPrefixes: readonly string[] = isInternationalRegime(options.regime)
    ? [
        accountFor(options.regime, 'cash_on_hand'),
        accountFor(options.regime, 'bank_account'),
        accountFor(options.regime, 'cash_in_transit'),
      ]
    : ['111', '112'];
  let query = withFalseTouches521(balances(ctx, legalEntityId, null, period.to, false, undefined, undefined, options.regime))
    .select(sql.lit('b01').as('part'))
    .unionAll(b02SnapshotBalances(ctx, legalEntityId, period.from, period.to, tagTouches521, options.regime).select(sql.lit('b02').as('part')));
  if (plan?.startOfYear) {
    query = query.unionAll(withFalseTouches521(balances(ctx, legalEntityId, null, plan.startOfYear, false, undefined, undefined, options.regime)).select(sql.lit('start').as('part')));
  }
  if (plan?.lastYear) {
    query = query.unionAll(b02SnapshotBalances(ctx, legalEntityId, plan.lastYear.from, plan.lastYear.to, tagTouches521, options.regime).select(sql.lit('last_year').as('part')));
  }
  if (plan?.previous) {
    query = query.unionAll(b02SnapshotBalances(ctx, legalEntityId, plan.previous.from, plan.previous.to, tagTouches521, options.regime).select(sql.lit('previous').as('part')));
  }

  if (!options.includeB03 && !options.includeB09) {
    const rows = await query.orderBy('part').orderBy('account_code').execute();
    const split = emptySplit();
    for (const { part, ...row } of rows) split[part as Part].push(row as BalanceRow);
    return { split, cashOpening: '0', cashLines: [], lastYearCashOpening: '0', lastYearCashLines: [], b09Opening: [], b09Movements: [], b09Parties: new Map() };
  }

  const b09OpenSql = options.includeB09 ? b09RowsQuery(ctx, legalEntityId, period.from, period.to, 'opening') : sql`SELECT NULL::text AS account_code, NULL::uuid AS party_id, '0'::numeric AS debit, '0'::numeric AS credit WHERE false`;
  const b09ActSql = options.includeB09 ? b09RowsQuery(ctx, legalEntityId, period.from, period.to, 'movements') : sql`SELECT NULL::text AS account_code, NULL::uuid AS party_id, '0'::numeric AS debit, '0'::numeric AS credit WHERE false`;
  const cashOpen = options.includeB03 ? cashOpeningSql(ctx, legalEntityId, period.from, period.to, cashPrefixes) : sql<string>`'0'::text`;
  const cashLines = options.includeB03 ? cashEntriesSql(ctx, legalEntityId, period.from, period.to, cashPrefixes) : sql<RawCashLine[]>`'[]'::json`;
  const lastCashOpen = options.includeB03 && plan?.lastYear ? cashOpeningSql(ctx, legalEntityId, plan.lastYear.from, plan.lastYear.to, cashPrefixes) : sql<string>`'0'::text`;
  const lastCashLines = options.includeB03 && plan?.lastYear ? cashEntriesSql(ctx, legalEntityId, plan.lastYear.from, plan.lastYear.to, cashPrefixes) : sql<RawCashLine[]>`'[]'::json`;

  interface SnapshotRow {
    balances: Array<BalanceRow & { part: Part }>;
    cash_opening: string;
    cash_lines: RawCashLine[];
    last_cash_opening: string;
    last_cash_lines: RawCashLine[];
    b09_opening: RawB09Row[];
    b09_activity: RawB09Row[];
    b09_parties: RawB09Party[];
  }
  const { rows } = await sql<SnapshotRow>`
    WITH bal AS (${query}),
    b09_open AS (${b09OpenSql}),
    b09_act AS (${b09ActSql})
    SELECT
      (SELECT coalesce(json_agg(json_build_object('part', b.part, 'account_code', b.account_code, 'party_id', b.party_id, 'reversal', b.reversal, 'debit', b.debit::text, 'credit', b.credit::text, 'touches_521', b.touches_521) ORDER BY b.part, b.account_code), '[]'::json) FROM bal AS b) AS balances,
      ${cashOpen} AS cash_opening,
      ${cashLines} AS cash_lines,
      ${lastCashOpen} AS last_cash_opening,
      ${lastCashLines} AS last_cash_lines,
      (SELECT coalesce(json_agg(json_build_object('account_code', o.account_code, 'party_id', o.party_id, 'debit', o.debit::text, 'credit', o.credit::text)), '[]'::json) FROM b09_open AS o) AS b09_opening,
      (SELECT coalesce(json_agg(json_build_object('account_code', a.account_code, 'party_id', a.party_id, 'debit', a.debit::text, 'credit', a.credit::text)), '[]'::json) FROM b09_act AS a) AS b09_activity,
      (SELECT coalesce(json_agg(json_build_object('id', p.id, 'name', p.name, 'tax_code', p.tax_code)), '[]'::json)
       FROM ludy_kernel.party AS p
       WHERE p.org_id = ${ctx.orgId}
         AND p.id IN (SELECT party_id FROM b09_open WHERE party_id IS NOT NULL UNION SELECT party_id FROM b09_act WHERE party_id IS NOT NULL)) AS b09_parties
  `.execute(ctx.trx);

  const row = rows[0];
  if (!row) throw new Error('the statements snapshot returned no row');
  const split = emptySplit();
  for (const { part, ...b } of row.balances) split[part].push(b);
  const b09Parties = new Map<string, B09PartyInfo>();
  for (const p of row.b09_parties) b09Parties.set(p.id, { name: p.name, taxCode: p.tax_code });
  const toB09 = (list: RawB09Row[]): B09RawRow[] =>
    list.map((r) => ({ accountCode: r.account_code, partyId: r.party_id, debit: r.debit ?? '0', credit: r.credit ?? '0' }));
  return {
    split,
    cashOpening: row.cash_opening ?? '0',
    cashLines: row.cash_lines ?? [],
    lastYearCashOpening: row.last_cash_opening ?? '0',
    lastYearCashLines: row.last_cash_lines ?? [],
    b09Opening: toB09(row.b09_opening ?? []),
    b09Movements: toB09(row.b09_activity ?? []),
    b09Parties,
  };
}

const amountsOf = (lines: ReportLine[]): ColumnAmounts => Object.fromEntries(lines.map((line) => [line.code, line.amount]));

function toIntlLineOut(l: IntlReportLine): IntlReportLineOut {
  return {
    key: l.key,
    labelEn: l.labelEn,
    labelVi: l.labelVi,
    amount: l.amount,
    ...(l.contra !== undefined ? { contra: l.contra } : {}),
    ...(l.total !== undefined ? { total: l.total } : {}),
    ...(l.accountCodes !== undefined ? { accountCodes: [...l.accountCodes] } : {}),
  };
}

function flattenIntlSectionLines(section: IntlReportSection, totalKey: string): StatementLine[] {
  return [
    ...section.lines.map((l) => ({ code: l.key, label: l.labelEn, amount: l.amount, total: Boolean(l.total) })),
    { code: totalKey, label: section.labelEn, amount: section.total, total: true },
  ];
}

function flattenIntlBalanceSheetLines(bs: InternationalBalanceSheet): StatementLine[] {
  return [
    ...flattenIntlSectionLines(bs.currentAssets, 'current_assets_total'),
    ...flattenIntlSectionLines(bs.nonCurrentAssets, 'non_current_assets_total'),
    { code: 'total_assets', label: bs.totalLabels.totalAssets.en, amount: bs.totalAssets, total: true },
    ...flattenIntlSectionLines(bs.currentLiabilities, 'current_liabilities_total'),
    ...flattenIntlSectionLines(bs.nonCurrentLiabilities, 'non_current_liabilities_total'),
    { code: 'total_liabilities', label: bs.totalLabels.totalLiabilities.en, amount: bs.totalLiabilities, total: true },
    ...flattenIntlSectionLines(bs.equity, 'total_equity'),
    {
      code: 'total_liabilities_and_equity',
      label: bs.totalLabels.totalLiabilitiesAndEquity.en,
      amount: bs.totalLiabilitiesAndEquity,
      total: true,
    },
  ];
}

function flattenIntlIncomeLines(is: InternationalIncomeStatement): StatementLine[] {
  return is.lines.map((l) => ({ code: l.key, label: l.labelEn, amount: l.amount, total: Boolean(l.total) }));
}

function flattenIntlCashFlowLines(cf: InternationalCashFlowDirect): StatementLine[] {
  return [
    ...cf.operating.lines.map((l) => ({ code: l.key, label: l.labelEn, amount: l.amount, total: Boolean(l.total) })),
    { code: 'operating_total', label: cf.operating.labelEn, amount: cf.operating.total, total: true },
    ...cf.investing.lines.map((l) => ({ code: l.key, label: l.labelEn, amount: l.amount, total: Boolean(l.total) })),
    { code: 'investing_total', label: cf.investing.labelEn, amount: cf.investing.total, total: true },
    ...cf.financing.lines.map((l) => ({ code: l.key, label: l.labelEn, amount: l.amount, total: Boolean(l.total) })),
    { code: 'financing_total', label: cf.financing.labelEn, amount: cf.financing.total, total: true },
    ...cf.summaryLines.map((l) => ({ code: l.key, label: l.labelEn, amount: l.amount, total: Boolean(l.total) })),
  ];
}

function comparedPeriod(
  period: LedgerPeriod | null,
  rows: BalanceRow[],
  legalEntityId: string,
  regime: AccountingRegime,
  bookCurrency = 'VND',
): ComparedPeriod | null {
  if (!period) return null;
  if (isInternationalRegime(regime)) {
    const tb = trialBalanceFromEntries(asEntries(rows, period.from, legalEntityId, bookCurrency), {
      legalEntityId,
      from: period.from,
      to: period.to,
      bookCurrency,
      excludeAccountPrefixes: [accountFor(regime, 'pnl_summary')],
    });
    const intlIs = buildInternationalIncomeStatement(regime, tb, { currency: bookCurrency });
    return {
      period: period.period,
      from: period.from,
      to: period.to,
      amounts: amountsOf(flattenIntlIncomeLines(intlIs)),
      unmapped: intlIs.unmapped.length,
    };
  }
  const b02 = buildB02(asEntries(rows, period.from, legalEntityId, bookCurrency), legalEntityId, period.from, period.to, bookCurrency, b02LinesFor(regime));
  return { period: period.period, from: period.from, to: period.to, amounts: amountsOf(b02.lines), unmapped: b02.unmapped.length };
}

async function unmappedRows(
  ctx: QueryContext,
  unmapped: UnmappedBalance[],
  books?: { legalEntityId: string; date: string },
): Promise<UnmappedRow[]> {
  if (unmapped.length === 0) return [];
  const chart = await chartAccounts(ctx, undefined, books);
  const partyIds = [...new Set(unmapped.flatMap((u) => (u.partyId ? [u.partyId] : [])))];
  const parties = new Map<string, string>();
  if (partyIds.length > 0) {
    for (const p of await ctx.trx.selectFrom('ludy_kernel.party').select(['id', 'name']).where('org_id', '=', ctx.orgId).where('id', 'in', partyIds).execute()) {
      parties.set(p.id, p.name);
    }
  }
  return unmapped.map((u) => ({
    accountCode: u.accountCode,
    accountName: chart.get(u.accountCode)?.name ?? null,
    partyName: u.partyId ? (parties.get(u.partyId) ?? null) : null,
    amount: u.amount,
  }));
}

async function readStatements(
  ctx: QueryContext,
  periodText: string,
  legalEntityId: string,
  withComparison: boolean,
  fiscalYearEndMonth?: number,
  options: { includeCashFlow?: boolean; includeNotes?: boolean } = {},
) {
  const fyEndMonth = fiscalYearEndMonth ?? (await readFiscalYearEndMonth(ctx, legalEntityId));
  const period = ledgerPeriod(periodText, fyEndMonth);
  const plan = withComparison ? comparisonPlan(period, fyEndMonth) : null;
  // The chart is the entity's books on the period's last day; the period and its comparison columns are read with that one map (a part booked under another chart is flagged, not refused).
  // B01's start-of-year column is a balance at one day, so its span is that day (#5204).
  const spans = [period, ...(plan?.lastYear ? [plan.lastYear] : []), ...(plan?.previous ? [plan.previous] : [])].map((p) => ({ from: p.from, to: p.to }));
  if (plan?.startOfYear) spans.push({ from: plan.startOfYear, to: plan.startOfYear });
  const [eff, bookCurrency] = await Promise.all([
    effectiveBooksRegime(ctx, legalEntityId, period.to),
    orgBookCurrency(ctx),
  ]);

  if (isInternationalRegime(eff.regime)) {
    const intlRegime: InternationalAccountingRegime = eff.regime;
    const includeCashFlow = options.includeCashFlow ?? withComparison;
    const [mixedCharts, snapshot] = await Promise.all([
      hasMixedChartSpans(ctx, legalEntityId, intlRegime, spans),
      statementSnapshot(ctx, period, legalEntityId, plan, { includeB03: includeCashFlow, includeB09: false, regime: intlRegime }),
    ]);
    const sums = snapshot.split;
    const closingCode = accountFor(intlRegime, 'pnl_summary');
    const bsTb = trialBalanceFromEntries(asEntries(sums.b01, period.to, legalEntityId, bookCurrency), {
      legalEntityId,
      asOf: period.to,
      bookCurrency,
    });
    const isTb = trialBalanceFromEntries(asEntries(sums.b02, period.from, legalEntityId, bookCurrency), {
      legalEntityId,
      from: period.from,
      to: period.to,
      bookCurrency,
      excludeAccountPrefixes: [closingCode],
    });
    const intlBs = buildInternationalBalanceSheet(intlRegime, bsTb, { currency: bookCurrency });
    const intlIs = buildInternationalIncomeStatement(intlRegime, isTb, { currency: bookCurrency });
    const [bsUnmapped, isUnmapped] = await Promise.all([
      unmappedRows(ctx, intlBs.unmapped, { legalEntityId, date: period.to }),
      unmappedRows(ctx, intlIs.unmapped, { legalEntityId, date: period.to }),
    ]);
    const bsCash = intlBs.currentAssets.lines.find((l) => l.key === 'cash_and_equivalents')?.amount;
    let intlCf: InternationalCashFlowDirect | undefined;
    let b03: B03Statement | undefined;
    if (includeCashFlow) {
      intlCf = buildInternationalCashFlowDirect(intlRegime, snapshot.cashOpening, groupCashEntries(snapshot.cashLines), {
        currency: bookCurrency,
        ...(bsCash !== undefined ? { actualClosingCash: bsCash } : {}),
      });
      const lastCf = plan?.lastYear
        ? buildInternationalCashFlowDirect(intlRegime, snapshot.lastYearCashOpening, groupCashEntries(snapshot.lastYearCashLines), {
            currency: bookCurrency,
          })
        : null;
      b03 = {
        method: 'direct',
        lines: flattenIntlCashFlowLines(intlCf),
        closingCash: intlCf.closingCash,
        from: period.from,
        to: period.to,
        lastYear:
          plan?.lastYear && lastCf
            ? {
                period: plan.lastYear.period,
                from: plan.lastYear.from,
                to: plan.lastYear.to,
                amounts: amountsOf(flattenIntlCashFlowLines(lastCf)),
              }
            : null,
      };
    }
    const international: InternationalStatementsPayload = {
      regime: intlRegime,
      currency: bookCurrency,
      balanceSheet: {
        ...intlBs,
        currentAssets: {
          ...intlBs.currentAssets,
          lines: intlBs.currentAssets.lines.map(toIntlLineOut),
        },
        nonCurrentAssets: {
          ...intlBs.nonCurrentAssets,
          lines: intlBs.nonCurrentAssets.lines.map(toIntlLineOut),
        },
        currentLiabilities: {
          ...intlBs.currentLiabilities,
          lines: intlBs.currentLiabilities.lines.map(toIntlLineOut),
        },
        nonCurrentLiabilities: {
          ...intlBs.nonCurrentLiabilities,
          lines: intlBs.nonCurrentLiabilities.lines.map(toIntlLineOut),
        },
        equity: {
          ...intlBs.equity,
          lines: intlBs.equity.lines.map(toIntlLineOut),
        },
        unmapped: bsUnmapped,
      },
      incomeStatement: {
        ...intlIs,
        lines: intlIs.lines.map(toIntlLineOut),
        unmapped: isUnmapped,
      },
      ...(intlCf
        ? {
            cashFlow: {
              ...intlCf,
              operating: {
                ...intlCf.operating,
                lines: intlCf.operating.lines.map(toIntlLineOut),
              },
              investing: {
                ...intlCf.investing,
                lines: intlCf.investing.lines.map(toIntlLineOut),
              },
              financing: {
                ...intlCf.financing,
                lines: intlCf.financing.lines.map(toIntlLineOut),
              },
              summaryLines: intlCf.summaryLines.map(toIntlLineOut),
            },
          }
        : {}),
    };
    const body: StatementsBody = {
      legalEntityId,
      period,
      regime: intlRegime,
      mixedCharts,
      currency: bookCurrency,
      b01: { asOf: period.to, lines: flattenIntlBalanceSheetLines(intlBs), unmapped: bsUnmapped, balanced: intlBs.balanced },
      b02: { from: period.from, to: period.to, lines: flattenIntlIncomeLines(intlIs), unmapped: isUnmapped },
      ...(b03 ? { b03 } : {}),
      international,
    };
    return { body, sums, plan, regime: intlRegime as AccountingRegime, setup: null, bookCurrency };
  }

  const books = await statementsBooks(ctx, legalEntityId, period.to, spans);
  const includeB03 = books.regime === 'tt133' && (options.includeCashFlow ?? withComparison);
  const includeB09 = books.regime === 'tt133' && (options.includeNotes ?? withComparison);
  const snapshot = await statementSnapshot(ctx, period, legalEntityId, plan, { includeB03, includeB09, regime: books.regime });
  const sums = snapshot.split;
  const defs = b02LinesFor(books.regime);
  const setup = b01For(books.regime);
  const b01 = buildB01(asEntries(sums.b01, period.to, legalEntityId, bookCurrency), legalEntityId, period.to, bookCurrency, setup);
  const b02 = buildB02(asEntries(sums.b02, period.from, legalEntityId, bookCurrency), legalEntityId, period.from, period.to, bookCurrency, defs);
  let b03: B03Statement | undefined;
  if (includeB03) {
    const currentB03 = buildB03Direct(snapshot.cashOpening, groupCashEntries(snapshot.cashLines), bookCurrency);
    const lastB03 = plan?.lastYear ? buildB03Direct(snapshot.lastYearCashOpening, groupCashEntries(snapshot.lastYearCashLines), bookCurrency) : null;
    b03 = {
      ...currentB03,
      from: period.from,
      to: period.to,
      lastYear: plan?.lastYear && lastB03 ? { period: plan.lastYear.period, from: plan.lastYear.from, to: plan.lastYear.to, amounts: amountsOf(lastB03.lines) } : null,
    };
  }
  const b09 = includeB09 ? buildB09Notes({ opening: snapshot.b09Opening, movements: snapshot.b09Movements, parties: snapshot.b09Parties }) : undefined;
  const body: StatementsBody = {
    legalEntityId,
    period,
    regime: books.regime,
    mixedCharts: books.mixedCharts,
    currency: bookCurrency,
    b01: { asOf: period.to, lines: withTotals(b01.lines, setup.defs), unmapped: await unmappedRows(ctx, b01.unmapped), balanced: b01.balanced },
    b02: { from: period.from, to: period.to, lines: withTotals(b02.lines, defs), unmapped: await unmappedRows(ctx, b02.unmapped) },
    ...(b03 ? { b03 } : {}),
    ...(b09 ? { b09 } : {}),
  };
  return { body, sums, plan, regime: books.regime as AccountingRegime, setup, bookCurrency };
}

export interface HtkkYearStatements {
  regime: StatementsRegime;
  mixedCharts: boolean;
  current?: {
    b01: { lines: StatementLine[]; balanced: boolean; unmappedCount: number };
    b02: { lines: StatementLine[]; unmappedCount: number };
    b03?: { lines: ReportLine[] };
  };
  previous?: {
    b01: { lines: StatementLine[]; balanced: boolean; unmappedCount: number };
    b02: { lines: StatementLine[]; unmappedCount: number };
    b03?: { lines: ReportLine[] };
  };
  trialBalance?: TrialBalance;
}

// Single-snapshot read for HTKK year-end filings (#8361): reads opening (as of year-1 end), current-year
// turnover (tagged with reversal and 911 closing flag), previous-year B02, chart accounts, and optional B03
// cash flows in ONE SQL statement so each fiscal year's ledger balances are scanned once instead of three times.
export async function loadHtkkYearStatements(
  ctx: QueryContext,
  year: number,
  legalEntityId: string,
  fiscalYearEndMonth: number,
  options: { includeCashFlow?: boolean } = {},
): Promise<HtkkYearStatements> {
  const period = ledgerPeriod(String(year), fiscalYearEndMonth);
  const plan = comparisonPlan(period, fiscalYearEndMonth);
  if (!plan.startOfYear || !plan.lastYear) {
    throw new DomainError('INVALID', 422, 'Năm xuất báo cáo HTKK phải từ 2001 trở đi');
  }
  const spans = [
    { from: period.from, to: period.to },
    { from: plan.lastYear.from, to: plan.lastYear.to },
    { from: plan.startOfYear, to: plan.startOfYear },
  ];
  const [eff, books, bookCurrency] = await Promise.all([
    effectiveBooksRegime(ctx, legalEntityId, period.to),
    statementsBooks(ctx, legalEntityId, period.to, spans),
    orgBookCurrency(ctx),
  ]);
  if (isInternationalRegime(eff.regime)) {
    throw new DomainError('STATEMENTS_HTKK_REGIME', 422, 'HTKK XML filing is only supported for Vietnam TT133 books');
  }
  if (books.regime === 'tt99' || books.mixedCharts) {
    return { regime: books.regime, mixedCharts: books.mixedCharts };
  }

  const startQuery = balances(ctx, legalEntityId, null, plan.startOfYear, false);
  // B02 only reads revenue, income and expense accounts (classes 5..8), so restrict the prior-year scan to those prefixes.
  const lastYearQuery = balances(ctx, legalEntityId, plan.lastYear.from, plan.lastYear.to, true, ['5', '6', '7', '8']);
  const kept = sql<string | null>`COALESCE(dp.duplicate_of, l.party_id)`;
  const isClosing = sql<boolean>`EXISTS (
    SELECT 1 FROM ludy_finance.journal_line AS c
    WHERE c.org_id = j.org_id AND c.entry_id = j.id
      AND ${prefixConditionSql(sql.ref('c.account_code'), CLOSING_ACCOUNT)}
  )`;
  const yearTurnoverQuery = ctx.trx
    .selectFrom('ludy_finance.journal_line as l')
    .innerJoin('ludy_finance.journal_entry as j', (join) => join.onRef('j.org_id', '=', 'l.org_id').onRef('j.id', '=', 'l.entry_id'))
    .leftJoin('ludy_kernel.party as dp', (join) => join.onRef('dp.org_id', '=', 'l.org_id').onRef('dp.id', '=', 'l.party_id'))
    .select('l.account_code')
    .select(kept.as('party_id'))
    .select((eb) => [
      sql<boolean>`j.reverses_entry_id IS NOT NULL`.as('reversal'),
      isClosing.as('is_closing'),
      eb.fn.sum<string | null>('l.debit').as('debit'),
      eb.fn.sum<string | null>('l.credit').as('credit'),
    ])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.legal_entity_id', '=', legalEntityId)
    .where('j.org_id', '=', ctx.orgId)
    .where('j.legal_entity_id', '=', legalEntityId)
    .where('j.entry_date', '>=', period.from)
    .where('j.entry_date', '<=', period.to)
    .groupBy(['l.account_code', kept, sql`j.reverses_entry_id IS NOT NULL`, isClosing]);

  const tt133 = ctx.trx.selectFrom('ludy_finance.account').select(['code', 'name', 'parent_code']);
  const own = ctx.trx.selectFrom('ludy_finance.org_account').select(['code', 'name', 'parent_code', 'root_code', 'active']).where('org_id', '=', ctx.orgId);

  const includeB03 = options.includeCashFlow === true;
  const cashOpen = includeB03 ? cashOpeningSql(ctx, legalEntityId, period.from, period.to) : sql<string>`'0'::text`;
  const cashLines = includeB03 ? cashEntriesSql(ctx, legalEntityId, period.from, period.to) : sql<RawCashLine[]>`'[]'::json`;
  const lastCashOpen = includeB03 ? cashOpeningSql(ctx, legalEntityId, plan.lastYear.from, plan.lastYear.to) : sql<string>`'0'::text`;
  const lastCashLines = includeB03 ? cashEntriesSql(ctx, legalEntityId, plan.lastYear.from, plan.lastYear.to) : sql<RawCashLine[]>`'[]'::json`;

  type YearTurnoverRow = BalanceRow & { is_closing: boolean };
  interface HtkkSnapshotRow {
    tt133: Tt133AccountRow[];
    own: OrgAccountRow[];
    start: BalanceRow[];
    year_turnover: YearTurnoverRow[];
    last_year: BalanceRow[];
    cash_opening: string;
    cash_lines: RawCashLine[];
    last_cash_opening: string;
    last_cash_lines: RawCashLine[];
  }

  const { rows } = await sql<HtkkSnapshotRow>`
    SELECT
      (SELECT coalesce(json_agg(json_build_object('code', a.code, 'name', a.name, 'parent_code', a.parent_code)), '[]'::json) FROM ${tt133} AS a) AS tt133,
      (SELECT coalesce(json_agg(json_build_object('code', a.code, 'name', a.name, 'parent_code', a.parent_code, 'root_code', a.root_code, 'active', a.active)), '[]'::json) FROM ${own} AS a) AS own,
      (SELECT coalesce(json_agg(json_build_object('account_code', s.account_code, 'party_id', s.party_id, 'reversal', s.reversal, 'debit', s.debit::text, 'credit', s.credit::text) ORDER BY s.account_code), '[]'::json) FROM ${startQuery} AS s) AS start,
      (SELECT coalesce(json_agg(json_build_object('account_code', y.account_code, 'party_id', y.party_id, 'reversal', y.reversal, 'is_closing', y.is_closing, 'debit', y.debit::text, 'credit', y.credit::text) ORDER BY y.account_code), '[]'::json) FROM ${yearTurnoverQuery} AS y) AS year_turnover,
      (SELECT coalesce(json_agg(json_build_object('account_code', ly.account_code, 'party_id', ly.party_id, 'reversal', ly.reversal, 'debit', ly.debit::text, 'credit', ly.credit::text) ORDER BY ly.account_code), '[]'::json) FROM ${lastYearQuery} AS ly) AS last_year,
      ${cashOpen} AS cash_opening,
      ${cashLines} AS cash_lines,
      ${lastCashOpen} AS last_cash_opening,
      ${lastCashLines} AS last_cash_lines
  `.execute(ctx.trx);

  const row = rows[0];
  if (!row) throw new Error('the HTKK statements snapshot returned no row');

  const defs = b02LinesFor(books.regime);
  const setup = b01For(books.regime);
  const startRows = row.start ?? [];
  const yearRows = row.year_turnover ?? [];
  const lastYearRows = row.last_year ?? [];

  const previousB01 = buildB01(asEntries(startRows, plan.startOfYear, legalEntityId, bookCurrency), legalEntityId, plan.startOfYear, bookCurrency, setup);
  const currentB01 = buildB01(asEntries([...startRows, ...yearRows], period.to, legalEntityId, bookCurrency), legalEntityId, period.to, bookCurrency, setup);
  const currentB02 = buildB02(
    asEntries(
      yearRows.filter((r) => !r.is_closing),
      period.from,
      legalEntityId,
      bookCurrency,
    ),
    legalEntityId,
    period.from,
    period.to,
    bookCurrency,
    defs,
  );
  const previousB02 = buildB02(asEntries(lastYearRows, plan.lastYear.from, legalEntityId, bookCurrency), legalEntityId, plan.lastYear.from, plan.lastYear.to, bookCurrency, defs);

  const currentB03 = includeB03 ? buildB03Direct(row.cash_opening ?? '0', groupCashEntries(row.cash_lines ?? []), bookCurrency) : undefined;
  const previousB03 = includeB03 ? buildB03Direct(row.last_cash_opening ?? '0', groupCashEntries(row.last_cash_lines ?? []), bookCurrency) : undefined;

  const chart = [...mergeChart(row.tt133 ?? [], row.own ?? []).values()]
    .map((a) => ({ code: a.code, name: a.name, parentCode: a.parentCode }))
    .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  const opening = startRows.map((o) => ({ accountCode: o.account_code, partyId: o.party_id, debit: o.debit ?? '0', credit: o.credit ?? '0' }));
  const periodLines: PeriodLine[] = yearRows.map((y, i) => ({
    entryId: `sum-${i}`,
    entryDate: period.to,
    reference: null,
    description: '',
    reversal: y.reversal,
    lineNo: i,
    accountCode: y.account_code,
    partyId: y.party_id,
    debit: y.debit ?? '0',
    credit: y.credit ?? '0',
  }));
  const tb = trialBalance(chart, opening, periodLines);

  return {
    regime: books.regime,
    mixedCharts: books.mixedCharts,
    current: {
      b01: { lines: withTotals(currentB01.lines, setup.defs), balanced: currentB01.balanced, unmappedCount: currentB01.unmapped.length },
      b02: { lines: withTotals(currentB02.lines, defs), unmappedCount: currentB02.unmapped.length },
      ...(currentB03 ? { b03: { lines: currentB03.lines } } : {}),
    },
    previous: {
      b01: { lines: withTotals(previousB01.lines, setup.defs), balanced: previousB01.balanced, unmappedCount: previousB01.unmapped.length },
      b02: { lines: withTotals(previousB02.lines, defs), unmappedCount: previousB02.unmapped.length },
      ...(previousB03 ? { b03: { lines: previousB03.lines } } : {}),
    },
    trialBalance: tb,
  };
}

// The same with the comparison columns (#2090), for the screen and the workbook.
export async function comparedStatements(ctx: QueryContext, periodText: string, legalEntityId: string, fiscalYearEndMonth?: number): Promise<FinancialStatements> {
  const [{ body, sums, plan, regime, setup, bookCurrency }, entityRow] = await Promise.all([
    readStatements(ctx, periodText, legalEntityId, true, fiscalYearEndMonth),
    ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['name', 'tax_code'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', legalEntityId)
      .executeTakeFirst(),
  ]);
  const start = plan?.startOfYear ?? null;
  const unit: BookExportUnit | undefined = entityRow ? { name: entityRow.name, taxCode: entityRow.tax_code } : undefined;
  if (isInternationalRegime(regime)) {
    const startIntlBs =
      start === null
        ? null
        : buildInternationalBalanceSheet(
            regime,
            trialBalanceFromEntries(asEntries(sums.start, start, legalEntityId, bookCurrency), {
              legalEntityId,
              asOf: start,
              bookCurrency,
            }),
            { currency: bookCurrency },
          );
    const comparison: StatementsComparison = {
      startOfYear:
        start === null || startIntlBs === null
          ? null
          : {
              asOf: start,
              amounts: amountsOf(flattenIntlBalanceSheetLines(startIntlBs)),
              balanced: startIntlBs.balanced,
              unmapped: startIntlBs.unmapped.length,
            },
      lastYear: comparedPeriod(plan?.lastYear ?? null, sums.last_year, legalEntityId, regime, bookCurrency),
      previous: comparedPeriod(plan?.previous ?? null, sums.previous, legalEntityId, regime, bookCurrency),
    };
    const variance = buildStatementsVariance({
      regime,
      bookCurrency,
      b01Lines: body.b01.lines,
      b01StartOfYearAmounts: comparison.startOfYear?.amounts ?? null,
      b02Lines: body.b02.lines,
      b02LastYearAmounts: comparison.lastYear?.amounts ?? null,
      b02PreviousAmounts: comparison.previous?.amounts ?? null,
      b03Lines: body.b03?.lines,
      b03LastYearAmounts: body.b03?.lastYear?.amounts ?? null,
    });
    return {
      ...body,
      ...(unit ? { unit } : {}),
      comparison,
      variance,
    };
  }
  const startB01 = start === null ? null : buildB01(asEntries(sums.start, start, legalEntityId, bookCurrency), legalEntityId, start, bookCurrency, setup!);
  const comparison: StatementsComparison = {
    startOfYear: start === null || startB01 === null ? null : { asOf: start, amounts: amountsOf(startB01.lines), balanced: startB01.balanced, unmapped: startB01.unmapped.length },
    lastYear: comparedPeriod(plan?.lastYear ?? null, sums.last_year, legalEntityId, regime, bookCurrency),
    previous: comparedPeriod(plan?.previous ?? null, sums.previous, legalEntityId, regime, bookCurrency),
  };
  const variance = buildStatementsVariance({
    regime,
    bookCurrency,
    b01Lines: body.b01.lines,
    b01StartOfYearAmounts: comparison.startOfYear?.amounts ?? null,
    b02Lines: body.b02.lines,
    b02LastYearAmounts: comparison.lastYear?.amounts ?? null,
    b02PreviousAmounts: comparison.previous?.amounts ?? null,
    b03Lines: body.b03?.lines,
    b03LastYearAmounts: body.b03?.lastYear?.amounts ?? null,
  });
  return {
    ...body,
    ...(unit ? { unit } : {}),
    comparison,
    variance,
  };
}

// ---------------------------------------------------------------------------
// Line-item GL drilldown query (Wave 7C-1A, issue #10958)
// ---------------------------------------------------------------------------

interface DrilldownVoucherRow {
  entry_id: string;
  entry_date: string;
  description: string | null;
  source_type: string;
  reversal: boolean;
  invoice_series: string | null;
  invoice_number: string | null;
  voucher_type: VoucherType | null;
  voucher_number: number | null;
  party_name: string | null;
  account_codes: string[] | null;
  amount_vnd: string;
}

function prefixDisjunctionSql(col: ReturnType<typeof sql.ref>, prefixes: readonly string[]): RawBuilder<boolean> {
  return sql<boolean>`(${sql.join(prefixes.map((p) => prefixConditionSql(col, p)), sql` OR `)})`;
}

function ruleLineImpactSql(statement: 'b01' | 'b02', rule: ExpandedAccountRule): RawBuilder<string> {
  const matchParts: RawBuilder<boolean>[] = [prefixDisjunctionSql(sql.ref('l.account_code'), rule.prefixes)];
  if (rule.exclude && rule.exclude.length > 0) {
    matchParts.push(sql<boolean>`NOT ${prefixDisjunctionSql(sql.ref('l.account_code'), rule.exclude)}`);
  }
  if (statement === 'b01' && (rule.take === 'debit' || rule.take === 'credit')) {
    const sideCond = rule.take === 'debit' ? sql`> 0` : sql`< 0`;
    if (rule.byParty) {
      matchParts.push(
        sql<boolean>`EXISTS (
          SELECT 1 FROM cur_party_net AS cpn
          WHERE cpn.account_code = l.account_code
            AND cpn.party_id IS NOT DISTINCT FROM COALESCE(lp_raw.duplicate_of, l.party_id)
            AND cpn.net ${sideCond}
        )`,
      );
    } else {
      matchParts.push(
        sql<boolean>`EXISTS (
          SELECT 1 FROM cur_acct_net AS can
          WHERE can.account_code = l.account_code
            AND can.net ${sideCond}
        )`,
      );
    }
  }
  if (statement === 'b02' && rule.skipEntriesTouching && rule.skipEntriesTouching.length > 0) {
    matchParts.push(
      sql<boolean>`NOT EXISTS (
        SELECT 1 FROM ludy_finance.journal_line AS sk
        WHERE sk.org_id = j.org_id
          AND sk.legal_entity_id = j.legal_entity_id
          AND sk.entry_id = j.id
          AND ${prefixDisjunctionSql(sql.ref('sk.account_code'), rule.skipEntriesTouching)}
      )`,
    );
  }
  const effDebit = sql`CASE WHEN j.reverses_entry_id IS NOT NULL THEN -l.credit ELSE l.debit END`;
  const effCredit = sql`CASE WHEN j.reverses_entry_id IS NOT NULL THEN -l.debit ELSE l.credit END`;
  let valueExpr: RawBuilder<unknown>;
  if (rule.take === 'debit' || rule.take === 'netDebit') {
    valueExpr = sql`(${effDebit} - ${effCredit})`;
  } else if (rule.take === 'credit' || rule.take === 'netCredit') {
    valueExpr = sql`(${effCredit} - ${effDebit})`;
  } else if (rule.take === 'debitTurnover') {
    valueExpr = effDebit;
  } else {
    valueExpr = effCredit;
  }
  const signedExpr = rule.effectiveSign === -1 ? sql`-(${valueExpr})` : valueExpr;
  return sql<string>`(CASE WHEN ${sql.join(matchParts, sql` AND `)} THEN ${signedExpr} ELSE 0::numeric END)`;
}

function toRawAccountRows(rows: ReadonlyArray<BalanceRow>): RawAccountBalanceRow[] {
  return rows.map((r) => ({
    accountCode: r.account_code,
    partyId: r.party_id,
    reversal: r.reversal,
    debit: r.debit ?? '0',
    credit: r.credit ?? '0',
  }));
}

function buildDrilldownAccounts(
  currentMap: ReadonlyMap<string, DecimalValue>,
  priorMap: ReadonlyMap<string, DecimalValue> | null,
  chart: ReadonlyMap<string, { name: string }>,
): {
  accounts: StatementLineDrilldownAccount[];
  lineTotal: StatementLineDrilldown['lineTotal'];
} {
  const codes = new Set<string>([...currentMap.keys(), ...(priorMap ? priorMap.keys() : [])]);
  let totalCurrent = money(0);
  let totalPrior = money(0);
  const accounts: StatementLineDrilldownAccount[] = [];

  for (const code of codes) {
    const cur = currentMap.get(code) ?? money(0);
    const pri = priorMap ? (priorMap.get(code) ?? money(0)) : null;
    if (cur.isZero() && (pri === null || pri.isZero())) continue;
    totalCurrent = totalCurrent.plus(cur);
    if (pri !== null) totalPrior = totalPrior.plus(pri);

    const curText = canonical(cur);
    const variance = pri !== null ? computeLineVariance(curText, canonical(pri)) : null;
    accounts.push({
      accountCode: code,
      accountName: chart.get(code)?.name ?? code,
      current: curText,
      prior: variance ? variance.prior : null,
      deltaVnd: variance ? variance.deltaVnd : null,
      deltaPct: variance ? variance.deltaPct : null,
      direction: variance ? variance.direction : null,
    });
  }

  accounts.sort((a, b) => {
    const aKey = parseDecimal(a.deltaVnd ?? a.current).abs();
    const bKey = parseDecimal(b.deltaVnd ?? b.current).abs();
    const diff = bKey.comparedTo(aKey);
    if (diff !== 0) return diff;
    return a.accountCode.localeCompare(b.accountCode);
  });

  const totalCurrentText = canonical(totalCurrent);
  const totalVariance = priorMap !== null ? computeLineVariance(totalCurrentText, canonical(totalPrior)) : null;
  return {
    accounts,
    lineTotal: {
      current: totalCurrentText,
      prior: totalVariance ? totalVariance.prior : null,
      deltaVnd: totalVariance ? totalVariance.deltaVnd : null,
      deltaPct: totalVariance ? totalVariance.deltaPct : null,
      direction: totalVariance ? totalVariance.direction : null,
    },
  };
}

function mapVoucherRow(r: DrilldownVoucherRow): StatementLineDrilldownVoucher {
  const label = formatDrilldownVoucherLabel({
    invoiceSeries: r.invoice_series,
    invoiceNumber: r.invoice_number,
    voucherType: r.voucher_type,
    voucherNumber: r.voucher_number,
    sourceType: r.source_type,
  });
  return {
    entryId: r.entry_id,
    voucherLabel: label,
    entryDate: r.entry_date,
    description: sanitizeDrilldownDescription(r.description, label),
    sourceKind: drilldownSourceKind(r.source_type),
    accountCodes: r.account_codes ?? [],
    partyName: r.party_name ?? null,
    amountVnd: canonical(parseDecimal(r.amount_vnd)),
    reversal: r.reversal,
  };
}

function expandB03TargetCodes(lineCode: string): Set<B03DirectCode> {
  const byCode = new Map(B03_DIRECT_LINES.map((d) => [d.code, d]));
  const result = new Set<B03DirectCode>();
  const visiting = new Set<string>();
  const walk = (code: string) => {
    if (visiting.has(code)) return;
    visiting.add(code);
    const def = byCode.get(code);
    if (!def) return;
    if (def.formula) {
      for (const [, part] of def.formula) walk(part);
    } else {
      result.add(code as B03DirectCode);
    }
    visiting.delete(code);
  };
  walk(lineCode);
  return result;
}

function enrichRankedDrilldownVouchersSql(ctx: QueryContext, legalEntityId: string, rankedCteName: 'ranked_entries' | 'ranked_cash_entries') {
  const rankedRef = sql.table(rankedCteName);
  return sql`
    SELECT
      re.id::text AS entry_id,
      re.entry_date::text AS entry_date,
      re.description,
      re.source_type,
      re.reversal,
      d.invoice_series,
      d.invoice_number,
      cv.voucher_type,
      cv.number AS voucher_number,
      COALESCE(
        dp.name,
        vp.name,
        (
          SELECT pg_catalog.min(lp.name)
          FROM ludy_kernel.party AS lp_raw
          INNER JOIN ludy_kernel.party AS lp
            ON lp.org_id = lp_raw.org_id AND lp.id = COALESCE(lp_raw.duplicate_of, lp_raw.id)
          WHERE lp_raw.org_id = ${ctx.orgId}::uuid
            AND lp_raw.id = ANY(re.line_party_ids)
        )
      ) AS party_name,
      re.account_codes,
      re.amount_num::text AS amount_vnd
    FROM ${rankedRef} AS re
    LEFT JOIN ludy_finance.purchase_document AS d
      ON d.org_id = ${ctx.orgId}::uuid
      AND d.legal_entity_id = ${legalEntityId}::uuid
      AND d.id = re.source_id
      AND re.source_type = 'finance.purchase_document'
    LEFT JOIN ludy_kernel.party AS dp_raw
      ON dp_raw.org_id = d.org_id AND dp_raw.id = d.party_id
    LEFT JOIN ludy_kernel.party AS dp
      ON dp.org_id = d.org_id AND dp.id = COALESCE(dp_raw.duplicate_of, d.party_id)
    LEFT JOIN ludy_finance.cash_voucher AS cv
      ON cv.org_id = ${ctx.orgId}::uuid
      AND cv.legal_entity_id = ${legalEntityId}::uuid
      AND cv.id = re.source_id
      AND re.source_type = ${VOUCHER_SOURCE}
    LEFT JOIN ludy_kernel.party AS vp_raw
      ON vp_raw.org_id = cv.org_id AND vp_raw.id = cv.party_id
    LEFT JOIN ludy_kernel.party AS vp
      ON vp.org_id = cv.org_id AND vp.id = COALESCE(vp_raw.duplicate_of, cv.party_id)
  `;
}

function dateSpanDays(fromDate: string, toDate: string): number {
  const fromMs = Date.parse(`${fromDate}T00:00:00Z`);
  const toMs = Date.parse(`${toDate}T00:00:00Z`);
  return Math.floor((toMs - fromMs) / 86_400_000) + 1;
}

async function queryB01OrB02Drilldown(
  ctx: QueryContext,
  legalEntityId: string,
  regime: StatementsRegime,
  statement: 'b01' | 'b02',
  lineCode: string,
  fromDate: string,
  toDate: string,
  compareFromDate: string | null,
  compareToDate: string | null,
  effectiveLimit: number,
): Promise<StatementLineDrilldown> {
  const defs = statement === 'b01' ? b01For(regime).defs : b02LinesFor(regime);
  const expanded = expandStatementLineRules(defs, lineCode);
  if (!expanded) {
    throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy chỉ tiêu báo cáo tài chính');
  }

  const prefixes = collectDisjointPrefixes(expanded.rules);
  const hasComparison = compareToDate !== null;
  if (prefixes.length === 0) {
    return {
      legalEntityId,
      regime,
      statement,
      lineCode: expanded.def.code,
      lineLabel: expanded.def.label,
      fromDate,
      toDate,
      compareFromDate,
      compareToDate,
      lineTotal: {
        current: '0',
        prior: hasComparison ? '0' : null,
        deltaVnd: hasComparison ? '0' : null,
        deltaPct: null,
        direction: hasComparison ? 'flat' : null,
      },
      accounts: [],
      vouchers: [],
      truncated: false,
    };
  }

  // Single READ COMMITTED snapshot for balances + top contributing vouchers.
  const currentBalQuery =
    statement === 'b01'
      ? balances(ctx, legalEntityId, null, toDate, false, prefixes)
      : balances(ctx, legalEntityId, fromDate, toDate, true, prefixes);

  let balUnion = currentBalQuery.select(sql.lit('current').as('part'));
  if (hasComparison) {
    const priorBalQuery =
      statement === 'b01'
        ? balances(ctx, legalEntityId, null, compareToDate, false, prefixes)
        : balances(ctx, legalEntityId, compareFromDate!, compareToDate, true, prefixes);
    balUnion = balUnion.unionAll(priorBalQuery.select(sql.lit('prior').as('part')));
  }

  const skipKeyLists = new Map<string, readonly string[]>();
  if (statement === 'b02') {
    for (const rule of expanded.rules) {
      if (rule.skipEntriesTouching && rule.skipEntriesTouching.length > 0) {
        const key = JSON.stringify(rule.skipEntriesTouching);
        if (!skipKeyLists.has(key)) skipKeyLists.set(key, rule.skipEntriesTouching);
      }
    }
    let idx = 0;
    for (const [, skipPrefixes] of skipKeyLists) {
      const partCurrent = `skip_cur_${idx}`;
      balUnion = balUnion.unionAll(
        balances(ctx, legalEntityId, fromDate, toDate, true, prefixes, skipPrefixes).select(sql.lit(partCurrent).as('part')),
      );
      if (hasComparison) {
        const partPrior = `skip_pri_${idx}`;
        balUnion = balUnion.unionAll(
          balances(ctx, legalEntityId, compareFromDate!, compareToDate, true, prefixes, skipPrefixes).select(sql.lit(partPrior).as('part')),
        );
      }
      idx += 1;
    }
  }

  const lineImpactExpr = sql.join(
    expanded.rules.map((rule) => ruleLineImpactSql(statement, rule)),
    sql` + `,
  );
  const needsByPartyDup =
    statement === 'b01' &&
    expanded.rules.some((rule) => rule.byParty === true && (rule.take === 'debit' || rule.take === 'credit'));
  const closingExcludeSql =
    statement === 'b02'
      ? sql`AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_line AS cl
          WHERE cl.org_id = j.org_id
            AND cl.legal_entity_id = j.legal_entity_id
            AND cl.entry_id = j.id
            AND ${prefixConditionSql(sql.ref('cl.account_code'), CLOSING_ACCOUNT)}
        )`
      : sql``;

  // Stage 1: compute line_impact once per journal_line and rank the top effectiveLimit + 1 entries
  // without touching metadata tables.
  const scoredLinesSql = sql`
    SELECT
      j.id,
      j.entry_date,
      j.description,
      j.source_type,
      j.source_id,
      (j.reverses_entry_id IS NOT NULL) AS reversal,
      l.account_code,
      l.party_id,
      (${lineImpactExpr}) AS line_impact
    FROM ludy_finance.journal_entry AS j
    INNER JOIN ludy_finance.journal_line AS l
      ON l.org_id = j.org_id AND l.legal_entity_id = j.legal_entity_id AND l.entry_id = j.id
    ${needsByPartyDup ? sql`LEFT JOIN ludy_kernel.party AS lp_raw ON lp_raw.org_id = l.org_id AND lp_raw.id = l.party_id` : sql``}
    WHERE j.org_id = ${ctx.orgId}::uuid
      AND j.legal_entity_id = ${legalEntityId}::uuid
      AND l.org_id = ${ctx.orgId}::uuid
      AND l.legal_entity_id = ${legalEntityId}::uuid
      AND j.entry_date >= ${fromDate}::date
      AND j.entry_date <= ${toDate}::date
      AND ${prefixDisjunctionSql(sql.ref('l.account_code'), prefixes)}
      ${closingExcludeSql}
  `;

  const rankedEntriesSql = sql`
    SELECT
      sl.id,
      sl.entry_date,
      sl.description,
      sl.source_type,
      sl.source_id,
      sl.reversal,
      ARRAY_AGG(DISTINCT sl.account_code ORDER BY sl.account_code) FILTER (WHERE sl.line_impact <> 0) AS account_codes,
      ARRAY_AGG(DISTINCT sl.party_id) FILTER (WHERE sl.party_id IS NOT NULL) AS line_party_ids,
      SUM(sl.line_impact) AS amount_num
    FROM scored_lines AS sl
    GROUP BY
      sl.id,
      sl.entry_date,
      sl.description,
      sl.source_type,
      sl.source_id,
      sl.reversal
    HAVING SUM(sl.line_impact) <> 0
    ORDER BY pg_catalog.abs(SUM(sl.line_impact)) DESC, sl.entry_date DESC, sl.id DESC
    LIMIT ${effectiveLimit + 1}
  `;

  // Stage 2: run the metadata LEFT JOINs strictly on the <= effectiveLimit + 1 winning rows.
  const topVouchersSql = enrichRankedDrilldownVouchersSql(ctx, legalEntityId, 'ranked_entries');

  interface DrilldownSnapshotRow {
    balances: Array<BalanceRow & { part: string }>;
    vouchers: DrilldownVoucherRow[];
  }

  const [{ rows }, chart] = await Promise.all([
    sql<DrilldownSnapshotRow>`
      WITH bal AS (${balUnion}),
      cur_acct_net AS (
        SELECT b.account_code, COALESCE(SUM(b.debit - b.credit), 0::numeric) AS net
        FROM bal AS b
        WHERE b.part = 'current'
        GROUP BY b.account_code
      ),
      cur_party_net AS (
        SELECT b.account_code, b.party_id, COALESCE(SUM(b.debit - b.credit), 0::numeric) AS net
        FROM bal AS b
        WHERE b.part = 'current'
        GROUP BY b.account_code, b.party_id
      ),
      scored_lines AS MATERIALIZED (${scoredLinesSql}),
      ranked_entries AS (${rankedEntriesSql}),
      top_vouchers AS (${topVouchersSql})
      SELECT
        (SELECT coalesce(json_agg(json_build_object(
          'part', b.part,
          'account_code', b.account_code,
          'party_id', b.party_id,
          'reversal', b.reversal,
          'debit', b.debit::text,
          'credit', b.credit::text
        ) ORDER BY b.part, b.account_code), '[]'::json) FROM bal AS b) AS balances,
        (SELECT coalesce(json_agg(row_to_json(v) ORDER BY pg_catalog.abs(v.amount_vnd::numeric) DESC, v.entry_date DESC, v.entry_id DESC), '[]'::json) FROM top_vouchers AS v) AS vouchers
    `.execute(ctx.trx),
    chartAccounts(ctx, undefined, { legalEntityId, date: toDate }),
  ]);

  const snap = rows[0];
  if (!snap) throw new Error('the statement drilldown snapshot returned no row');

  const byPart = new Map<string, BalanceRow[]>();
  for (const { part, ...row } of snap.balances ?? []) {
    const list = byPart.get(part) ?? [];
    list.push(row);
    byPart.set(part, list);
  }

  const skipCurMap = new Map<string, RawAccountBalanceRow[]>();
  const skipPriMap = new Map<string, RawAccountBalanceRow[]>();
  let idx = 0;
  for (const [skipKey] of skipKeyLists) {
    skipCurMap.set(skipKey, toRawAccountRows(byPart.get(`skip_cur_${idx}`) ?? []));
    if (hasComparison) skipPriMap.set(skipKey, toRawAccountRows(byPart.get(`skip_pri_${idx}`) ?? []));
    idx += 1;
  }

  const currentMap = evaluateRulesByAccount(statement, expanded.rules, toRawAccountRows(byPart.get('current') ?? []), skipCurMap);
  const priorMap = hasComparison
    ? evaluateRulesByAccount(statement, expanded.rules, toRawAccountRows(byPart.get('prior') ?? []), skipPriMap)
    : null;

  const { accounts, lineTotal } = buildDrilldownAccounts(currentMap, priorMap, chart);
  const rawVouchers = snap.vouchers ?? [];
  const truncated = rawVouchers.length > effectiveLimit;
  const vouchers = rawVouchers.slice(0, effectiveLimit).map(mapVoucherRow);

  return {
    legalEntityId,
    regime,
    statement,
    lineCode: expanded.def.code,
    lineLabel: expanded.def.label,
    fromDate,
    toDate,
    compareFromDate,
    compareToDate,
    lineTotal,
    accounts,
    vouchers,
    truncated,
  };
}

async function queryB03Drilldown(
  ctx: QueryContext,
  legalEntityId: string,
  regime: StatementsRegime,
  lineCode: string,
  fromDate: string,
  toDate: string,
  compareFromDate: string | null,
  compareToDate: string | null,
  effectiveLimit: number,
): Promise<StatementLineDrilldown> {
  const def = B03_DIRECT_LINES.find((d) => d.code === lineCode);
  if (!def) {
    throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy chỉ tiêu báo cáo lưu chuyển tiền tệ');
  }

  const hasComparison = compareFromDate !== null && compareToDate !== null;
  const [chart, bookCurrency] = await Promise.all([
    chartAccounts(ctx, undefined, { legalEntityId, date: toDate }),
    orgBookCurrency(ctx),
  ]);

  // Opening cash ('60') and Closing cash ('70') map directly to cash/bank accounts 111 and 112.
  if (lineCode === '60' || lineCode === '70') {
    const cashOpeningByAcct = (from: string, to: string) => sql<Array<{ account_code: string; net: string }>>`(
      SELECT COALESCE(json_agg(json_build_object('account_code', r.account_code, 'net', r.net::text) ORDER BY r.account_code), '[]'::json)
      FROM (
        SELECT l.account_code, COALESCE(pg_catalog.sum(l.debit - l.credit), 0) AS net
        FROM ludy_finance.journal_line l
        JOIN ludy_finance.journal_entry j ON j.org_id = l.org_id AND j.id = l.entry_id
        WHERE l.org_id = ${ctx.orgId}
          AND l.legal_entity_id = ${legalEntityId}
          AND j.org_id = ${ctx.orgId}
          AND j.legal_entity_id = ${legalEntityId}
          AND (
            j.entry_date < ${from}::date
            OR (j.entry_date >= ${from}::date AND j.entry_date <= ${to}::date AND ${isOpeningEntrySql})
          )
          AND ${prefixDisjunctionSql(sql.ref('l.account_code'), ['111', '112'])}
        GROUP BY l.account_code
      ) AS r
    )`;
    const cashClosingByAcct = (asOf: string) => sql<Array<{ account_code: string; net: string }>>`(
      SELECT COALESCE(json_agg(json_build_object('account_code', r.account_code, 'net', r.net::text) ORDER BY r.account_code), '[]'::json)
      FROM (
        SELECT b.account_code, COALESCE(pg_catalog.sum(b.debit - b.credit), 0) AS net
        FROM (${balances(ctx, legalEntityId, null, asOf, false, ['111', '112'])}) AS b
        GROUP BY b.account_code
      ) AS r
    )`;
    const voucherFilter = lineCode === '60' ? sql`AND ${isOpeningEntrySql}` : sql`AND NOT ${isOpeningEntrySql}`;
    const rankedCashEntriesSql = sql`
      SELECT
        j.id,
        j.entry_date,
        j.description,
        j.source_type,
        j.source_id,
        (j.reverses_entry_id IS NOT NULL) AS reversal,
        ARRAY_AGG(DISTINCT l.account_code ORDER BY l.account_code) AS account_codes,
        ARRAY_AGG(DISTINCT l.party_id) FILTER (WHERE l.party_id IS NOT NULL) AS line_party_ids,
        SUM(l.debit - l.credit) AS amount_num
      FROM ludy_finance.journal_entry AS j
      INNER JOIN ludy_finance.journal_line AS l
        ON l.org_id = j.org_id AND l.legal_entity_id = j.legal_entity_id AND l.entry_id = j.id
      WHERE j.org_id = ${ctx.orgId}::uuid
        AND j.legal_entity_id = ${legalEntityId}::uuid
        AND l.org_id = ${ctx.orgId}::uuid
        AND l.legal_entity_id = ${legalEntityId}::uuid
        AND j.entry_date >= ${fromDate}::date
        AND j.entry_date <= ${toDate}::date
        AND ${prefixDisjunctionSql(sql.ref('l.account_code'), ['111', '112'])}
        ${voucherFilter}
      GROUP BY j.id, j.entry_date, j.description, j.source_type, j.source_id, j.reverses_entry_id
      HAVING SUM(l.debit - l.credit) <> 0
      ORDER BY pg_catalog.abs(SUM(l.debit - l.credit)) DESC, j.entry_date DESC, j.id DESC
      LIMIT ${effectiveLimit + 1}
    `;
    const topCashVouchersSql = enrichRankedDrilldownVouchersSql(ctx, legalEntityId, 'ranked_cash_entries');

    interface B03CashRow {
      current_accts: Array<{ account_code: string; net: string }>;
      prior_accts: Array<{ account_code: string; net: string }>;
      vouchers: DrilldownVoucherRow[];
    }
    const { rows } = await sql<B03CashRow>`
      WITH ranked_cash_entries AS (${rankedCashEntriesSql}),
      top_vouchers AS (${topCashVouchersSql})
      SELECT
        ${lineCode === '60' ? cashOpeningByAcct(fromDate, toDate) : cashClosingByAcct(toDate)} AS current_accts,
        ${hasComparison ? (lineCode === '60' ? cashOpeningByAcct(compareFromDate, compareToDate) : cashClosingByAcct(compareToDate)) : sql`'[]'::json`} AS prior_accts,
        (SELECT coalesce(json_agg(row_to_json(v) ORDER BY pg_catalog.abs(v.amount_vnd::numeric) DESC, v.entry_date DESC, v.entry_id DESC), '[]'::json) FROM top_vouchers AS v) AS vouchers
    `.execute(ctx.trx);
    const snap = rows[0];
    if (!snap) throw new Error('the B03 cash drilldown snapshot returned no row');
    const curMap = new Map<string, DecimalValue>();
    for (const r of snap.current_accts ?? []) curMap.set(r.account_code, parseDecimal(r.net));
    const priMap = hasComparison ? new Map<string, DecimalValue>() : null;
    if (priMap) {
      for (const r of snap.prior_accts ?? []) priMap.set(r.account_code, parseDecimal(r.net));
    }
    const { accounts, lineTotal } = buildDrilldownAccounts(curMap, priMap, chart);
    const rawVouchers = snap.vouchers ?? [];
    return {
      legalEntityId,
      regime,
      statement: 'b03',
      lineCode: def.code,
      lineLabel: def.label,
      fromDate,
      toDate,
      compareFromDate,
      compareToDate,
      lineTotal,
      accounts,
      vouchers: rawVouchers.slice(0, effectiveLimit).map(mapVoucherRow),
      truncated: rawVouchers.length > effectiveLimit,
    };
  }

  // Activity B03 line (leaf or section subtotal 20/30/40/50): classify entries with exact buildB03Direct parity.
  const targetCodes = expandB03TargetCodes(lineCode);
  interface B03EntriesSnap {
    current_lines: RawCashLine[];
    prior_lines: RawCashLine[];
  }
  const { rows } = await sql<B03EntriesSnap>`
    SELECT
      ${cashEntriesSql(ctx, legalEntityId, fromDate, toDate)} AS current_lines,
      ${hasComparison ? cashEntriesSql(ctx, legalEntityId, compareFromDate, compareToDate) : sql<RawCashLine[]>`'[]'::json`} AS prior_lines
  `.execute(ctx.trx);
  const snap = rows[0];
  if (!snap) throw new Error('the B03 activity drilldown snapshot returned no row');

  const currentMap = new Map<string, DecimalValue>();
  const matchedEntries: Array<{ entryId: string; amount: DecimalValue; accountCodes: string[] }> = [];

  for (const entry of groupCashEntries(snap.current_lines ?? [])) {
    let entrySum = money(0);
    const acctSet = new Set<string>();
    for (const c of classifyB03EntryContributions(entry, bookCurrency)) {
      if (!targetCodes.has(c.code)) continue;
      entrySum = entrySum.plus(parseDecimal(c.amount));
      for (const ac of c.accountContributions) {
        acctSet.add(ac.accountCode);
        currentMap.set(ac.accountCode, (currentMap.get(ac.accountCode) ?? money(0)).plus(parseDecimal(ac.amount)));
      }
    }
    if (!entrySum.isZero()) {
      matchedEntries.push({ entryId: entry.entryId, amount: entrySum, accountCodes: [...acctSet].sort() });
    }
  }

  const priorMap = hasComparison ? new Map<string, DecimalValue>() : null;
  if (priorMap) {
    for (const entry of groupCashEntries(snap.prior_lines ?? [])) {
      for (const c of classifyB03EntryContributions(entry, bookCurrency)) {
        if (!targetCodes.has(c.code)) continue;
        for (const ac of c.accountContributions) {
          priorMap.set(ac.accountCode, (priorMap.get(ac.accountCode) ?? money(0)).plus(parseDecimal(ac.amount)));
        }
      }
    }
  }

  matchedEntries.sort((a, b) => b.amount.abs().comparedTo(a.amount.abs()) || b.entryId.localeCompare(a.entryId));
  const truncated = matchedEntries.length > effectiveLimit;
  const topEntries = matchedEntries.slice(0, effectiveLimit);
  const topIds = topEntries.map((e) => e.entryId);

  const vouchers: StatementLineDrilldownVoucher[] = [];
  if (topIds.length > 0) {
    interface B03MetaRow {
      entry_id: string;
      entry_date: string;
      description: string | null;
      source_type: string;
      reversal: boolean;
      invoice_series: string | null;
      invoice_number: string | null;
      voucher_type: VoucherType | null;
      voucher_number: number | null;
      party_name: string | null;
    }
    const metaResult = await sql<B03MetaRow>`
      SELECT
        j.id::text AS entry_id,
        j.entry_date::text AS entry_date,
        j.description,
        j.source_type,
        (j.reverses_entry_id IS NOT NULL) AS reversal,
        d.invoice_series,
        d.invoice_number,
        cv.voucher_type,
        cv.number AS voucher_number,
        COALESCE(dp.name, vp.name, MIN(lp.name)) AS party_name
      FROM ludy_finance.journal_entry AS j
      LEFT JOIN ludy_finance.journal_line AS l ON l.org_id = j.org_id AND l.legal_entity_id = j.legal_entity_id AND l.entry_id = j.id
      LEFT JOIN ludy_finance.purchase_document AS d
        ON d.org_id = j.org_id AND d.legal_entity_id = j.legal_entity_id AND d.id = j.source_id AND j.source_type = 'finance.purchase_document'
      LEFT JOIN ludy_kernel.party AS dp_raw ON dp_raw.org_id = d.org_id AND dp_raw.id = d.party_id
      LEFT JOIN ludy_kernel.party AS dp ON dp.org_id = d.org_id AND dp.id = COALESCE(dp_raw.duplicate_of, d.party_id)
      LEFT JOIN ludy_finance.cash_voucher AS cv
        ON cv.org_id = j.org_id AND cv.legal_entity_id = j.legal_entity_id AND cv.id = j.source_id AND j.source_type = ${VOUCHER_SOURCE}
      LEFT JOIN ludy_kernel.party AS vp_raw ON vp_raw.org_id = cv.org_id AND vp_raw.id = cv.party_id
      LEFT JOIN ludy_kernel.party AS vp ON vp.org_id = cv.org_id AND vp.id = COALESCE(vp_raw.duplicate_of, cv.party_id)
      LEFT JOIN ludy_kernel.party AS lp_raw ON lp_raw.org_id = l.org_id AND lp_raw.id = l.party_id
      LEFT JOIN ludy_kernel.party AS lp ON lp.org_id = l.org_id AND lp.id = COALESCE(lp_raw.duplicate_of, l.party_id)
      WHERE j.org_id = ${ctx.orgId}
        AND j.legal_entity_id = ${legalEntityId}
        AND j.id IN (${sql.join(topIds.map((id) => sql`${id}::uuid`))})
      GROUP BY j.id, j.entry_date, j.description, j.source_type, j.reverses_entry_id, d.invoice_series, d.invoice_number, cv.voucher_type, cv.number, dp.name, vp.name
    `.execute(ctx.trx);
    const metaById = new Map(metaResult.rows.map((r) => [r.entry_id, r]));
    for (const item of topEntries) {
      const m = metaById.get(item.entryId);
      if (!m) continue;
      vouchers.push(
        mapVoucherRow({
          ...m,
          account_codes: item.accountCodes,
          amount_vnd: canonical(item.amount),
        }),
      );
    }
  }

  const { accounts, lineTotal } = buildDrilldownAccounts(currentMap, priorMap, chart);
  return {
    legalEntityId,
    regime,
    statement: 'b03',
    lineCode: def.code,
    lineLabel: def.label,
    fromDate,
    toDate,
    compareFromDate,
    compareToDate,
    lineTotal,
    accounts,
    vouchers,
    truncated,
  };
}

async function queryInternationalStatementDrilldown(
  ctx: QueryContext,
  legalEntityId: string,
  regime: InternationalAccountingRegime,
  statement: 'b01' | 'b02',
  lineCode: string,
  fromDate: string,
  toDate: string,
  compareFromDate: string | null,
  compareToDate: string | null,
  effectiveLimit: number,
): Promise<StatementLineDrilldown> {
  const resolved = resolveInternationalStatementLine(regime, statement, lineCode);
  if (!resolved) {
    throw new DomainError('NOT_FOUND', 404, 'Statement line not found');
  }

  const rules: readonly ExpandedAccountRule[] = resolved.rules;
  const prefixes = collectDisjointPrefixes(rules);
  const hasComparison =
    statement === 'b01' ? compareToDate !== null : compareFromDate !== null && compareToDate !== null;
  if (prefixes.length === 0) {
    return {
      legalEntityId,
      regime,
      statement,
      lineCode: resolved.code,
      lineLabel: resolved.labelEn,
      fromDate,
      toDate,
      compareFromDate,
      compareToDate,
      lineTotal: {
        current: '0',
        prior: hasComparison ? '0' : null,
        deltaVnd: hasComparison ? '0' : null,
        deltaPct: null,
        direction: hasComparison ? 'flat' : null,
      },
      accounts: [],
      vouchers: [],
      truncated: false,
    };
  }

  const closingAccount = accountFor(regime, 'pnl_summary');

  // Single READ COMMITTED snapshot for balances + top contributing vouchers.
  const currentBalQuery =
    statement === 'b01'
      ? balances(ctx, legalEntityId, null, toDate, false, prefixes, undefined, regime)
      : balances(ctx, legalEntityId, fromDate, toDate, true, prefixes, undefined, regime);

  let balUnion = currentBalQuery.select(sql.lit('current').as('part'));
  if (hasComparison && compareToDate !== null) {
    const priorBalQuery =
      statement === 'b01'
        ? balances(ctx, legalEntityId, null, compareToDate, false, prefixes, undefined, regime)
        : balances(ctx, legalEntityId, compareFromDate, compareToDate, true, prefixes, undefined, regime);
    balUnion = balUnion.unionAll(priorBalQuery.select(sql.lit('prior').as('part')));
  }

  const lineImpactExpr = sql.join(
    rules.map((rule) => ruleLineImpactSql(statement, rule)),
    sql` + `,
  );
  const needsByPartyDup =
    statement === 'b01' &&
    rules.some((rule) => rule.byParty === true && (rule.take === 'debit' || rule.take === 'credit'));
  const closingExcludeSql =
    statement === 'b02'
      ? sql`AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_line AS cl
          WHERE cl.org_id = j.org_id
            AND cl.legal_entity_id = j.legal_entity_id
            AND cl.entry_id = j.id
            AND ${prefixConditionSql(sql.ref('cl.account_code'), closingAccount)}
        )`
      : sql``;

  // Stage 1: compute line_impact once per journal_line and rank the top effectiveLimit + 1 entries
  // without touching metadata tables.
  const scoredLinesSql = sql`
    SELECT
      j.id,
      j.entry_date,
      j.description,
      j.source_type,
      j.source_id,
      (j.reverses_entry_id IS NOT NULL) AS reversal,
      l.account_code,
      l.party_id,
      (${lineImpactExpr}) AS line_impact
    FROM ludy_finance.journal_entry AS j
    INNER JOIN ludy_finance.journal_line AS l
      ON l.org_id = j.org_id AND l.legal_entity_id = j.legal_entity_id AND l.entry_id = j.id
    ${needsByPartyDup ? sql`LEFT JOIN ludy_kernel.party AS lp_raw ON lp_raw.org_id = l.org_id AND lp_raw.id = l.party_id` : sql``}
    WHERE j.org_id = ${ctx.orgId}::uuid
      AND j.legal_entity_id = ${legalEntityId}::uuid
      AND l.org_id = ${ctx.orgId}::uuid
      AND l.legal_entity_id = ${legalEntityId}::uuid
      AND j.entry_date >= ${fromDate}::date
      AND j.entry_date <= ${toDate}::date
      AND ${prefixDisjunctionSql(sql.ref('l.account_code'), prefixes)}
      ${closingExcludeSql}
  `;

  const rankedEntriesSql = sql`
    SELECT
      sl.id,
      sl.entry_date,
      sl.description,
      sl.source_type,
      sl.source_id,
      sl.reversal,
      ARRAY_AGG(DISTINCT sl.account_code ORDER BY sl.account_code) FILTER (WHERE sl.line_impact <> 0) AS account_codes,
      ARRAY_AGG(DISTINCT sl.party_id) FILTER (WHERE sl.party_id IS NOT NULL) AS line_party_ids,
      SUM(sl.line_impact) AS amount_num
    FROM scored_lines AS sl
    GROUP BY
      sl.id,
      sl.entry_date,
      sl.description,
      sl.source_type,
      sl.source_id,
      sl.reversal
    HAVING SUM(sl.line_impact) <> 0
    ORDER BY pg_catalog.abs(SUM(sl.line_impact)) DESC, sl.entry_date DESC, sl.id DESC
    LIMIT ${effectiveLimit + 1}
  `;

  // Stage 2: run the metadata LEFT JOINs strictly on the <= effectiveLimit + 1 winning rows.
  const topVouchersSql = enrichRankedDrilldownVouchersSql(ctx, legalEntityId, 'ranked_entries');

  interface IntlDrilldownSnapshotRow {
    balances: Array<BalanceRow & { part: string }>;
    vouchers: DrilldownVoucherRow[];
  }

  const [{ rows }, chart] = await Promise.all([
    sql<IntlDrilldownSnapshotRow>`
      WITH bal AS (${balUnion}),
      cur_party_net AS (
        SELECT b.account_code, b.party_id, COALESCE(SUM(b.debit - b.credit), 0::numeric) AS net
        FROM bal AS b
        WHERE b.part = 'current'
        GROUP BY b.account_code, b.party_id
      ),
      scored_lines AS MATERIALIZED (${scoredLinesSql}),
      ranked_entries AS (${rankedEntriesSql}),
      top_vouchers AS (${topVouchersSql})
      SELECT
        (SELECT coalesce(json_agg(json_build_object(
          'part', b.part,
          'account_code', b.account_code,
          'party_id', b.party_id,
          'reversal', b.reversal,
          'debit', b.debit::text,
          'credit', b.credit::text
        ) ORDER BY b.part, b.account_code), '[]'::json) FROM bal AS b) AS balances,
        (SELECT coalesce(json_agg(row_to_json(v) ORDER BY pg_catalog.abs(v.amount_vnd::numeric) DESC, v.entry_date DESC, v.entry_id DESC), '[]'::json) FROM top_vouchers AS v) AS vouchers
    `.execute(ctx.trx),
    chartAccounts(ctx, undefined, { legalEntityId, date: toDate }),
  ]);

  const snap = rows[0];
  if (!snap) throw new Error('the international statement drilldown snapshot returned no row');

  const byPart = new Map<string, BalanceRow[]>();
  for (const { part, ...row } of snap.balances ?? []) {
    const list = byPart.get(part) ?? [];
    list.push(row);
    byPart.set(part, list);
  }

  const currentMap = evaluateRulesByAccount(statement, rules, toRawAccountRows(byPart.get('current') ?? []));
  const priorMap = hasComparison
    ? evaluateRulesByAccount(statement, rules, toRawAccountRows(byPart.get('prior') ?? []))
    : null;

  const { accounts, lineTotal } = buildDrilldownAccounts(currentMap, priorMap, chart);
  const rawVouchers = snap.vouchers ?? [];
  const truncated = rawVouchers.length > effectiveLimit;
  const vouchers = rawVouchers.slice(0, effectiveLimit).map(mapVoucherRow);

  return {
    legalEntityId,
    regime,
    statement,
    lineCode: resolved.code,
    lineLabel: resolved.labelEn,
    fromDate,
    toDate,
    compareFromDate,
    compareToDate,
    lineTotal,
    accounts,
    vouchers,
    truncated,
  };
}

export const statementLineDrilldownQuery = defineQuery({
  name: 'finance.statement.line_drilldown',
  input: zStatementLineDrilldownInput,
  access: ALL,
  handler: async (ctx, input): Promise<StatementLineDrilldown> => {
    if (input.fromDate > input.toDate) {
      throw new DomainError('INVALID', 422, 'Ngày bắt đầu phải nhỏ hơn hoặc bằng ngày kết thúc');
    }
    let compareFromDate: string | null = input.compareFromDate ?? null;
    let compareToDate: string | null = input.compareToDate ?? null;
    if (input.statement === 'b01') {
      if (compareFromDate !== null && compareToDate === null) {
        throw new DomainError('INVALID', 422, 'Cần nhập ngày kết thúc cho kỳ so sánh');
      }
      if (compareFromDate !== null && compareToDate !== null && compareFromDate > compareToDate) {
        throw new DomainError('INVALID', 422, 'Ngày bắt đầu kỳ so sánh phải nhỏ hơn hoặc bằng ngày kết thúc');
      }
    } else {
      if ((compareFromDate === null) !== (compareToDate === null)) {
        throw new DomainError('INVALID', 422, 'Cần nhập đủ từ ngày và đến ngày cho kỳ so sánh');
      }
      if (compareFromDate !== null && compareToDate !== null && compareFromDate > compareToDate) {
        throw new DomainError('INVALID', 422, 'Ngày bắt đầu kỳ so sánh phải nhỏ hơn hoặc bằng ngày kết thúc');
      }
    }

    if (
      dateSpanDays(input.fromDate, input.toDate) > STATEMENT_DRILLDOWN_MAX_SPAN_DAYS ||
      (compareFromDate !== null &&
        compareToDate !== null &&
        dateSpanDays(compareFromDate, compareToDate) > STATEMENT_DRILLDOWN_MAX_SPAN_DAYS)
    ) {
      throw new DomainError(
        'INVALID',
        422,
        `Khoảng thời gian xem chi tiết báo cáo tài chính tối đa là ${STATEMENT_DRILLDOWN_MAX_SPAN_DAYS} ngày`,
      );
    }

    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const effectiveLimit = Math.min(input.limit ?? STATEMENT_DRILLDOWN_LIMIT_DEFAULT, STATEMENT_DRILLDOWN_LIMIT_MAX);
    const eff = await effectiveBooksRegime(ctx, legalEntityId, input.toDate);
    if (isInternationalRegime(eff.regime)) {
      if (input.statement === 'b03') {
        throw new DomainError(
          'INVALID',
          422,
          'Statement line drilldown for international standards currently supports Balance Sheet (b01) and Income Statement (b02) lines only',
        );
      }
      return queryInternationalStatementDrilldown(
        ctx,
        legalEntityId,
        eff.regime,
        input.statement,
        input.lineCode,
        input.fromDate,
        input.toDate,
        compareFromDate,
        compareToDate,
        effectiveLimit,
      );
    }
    const spans = [
      { from: input.fromDate, to: input.toDate },
      ...(compareToDate !== null ? [{ from: compareFromDate ?? compareToDate, to: compareToDate }] : []),
    ];
    const books = await statementsBooks(ctx, legalEntityId, input.toDate, spans);

    if (input.statement === 'b03') {
      if (books.regime !== 'tt133') {
        throw new DomainError('INVALID', 422, 'Báo cáo lưu chuyển tiền tệ B03 hiện chỉ hỗ trợ chế độ kế toán TT133');
      }
      return queryB03Drilldown(
        ctx,
        legalEntityId,
        books.regime,
        input.lineCode,
        input.fromDate,
        input.toDate,
        compareFromDate,
        compareToDate,
        effectiveLimit,
      );
    }

    return queryB01OrB02Drilldown(
      ctx,
      legalEntityId,
      books.regime,
      input.statement,
      input.lineCode,
      input.fromDate,
      input.toDate,
      compareFromDate,
      compareToDate,
      effectiveLimit,
    );
  },
});

export const statementsPeriodQuery = defineQuery({
  name: 'finance.statements.period',
  input: zStatementsInput.extend({ fiscalYearEndMonth: z.number().int().min(1).max(12).optional() }),
  access: ALL,
  handler: async (ctx, input): Promise<FinancialStatements> => {
    if (input.fiscalYearEndMonth !== undefined && ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Không thể tự chọn tháng kết thúc năm tài chính');
    }
    return comparedStatements(ctx, input.period, await resolveLegalEntity(ctx, input.legalEntityId), input.fiscalYearEndMonth);
  },
});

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

export const cashBasisPnlQuery = defineQuery({
  name: 'finance.statements.cash_basis_pnl',
  input: zCashBasisPnlInput,
  access: ALL,
  handler: async (ctx, input): Promise<CashBasisPnl> => {
    const [legalEntityId, bookCurrency] = await Promise.all([
      resolveLegalEntity(ctx, input.legalEntityId),
      orgBookCurrency(ctx),
    ]);
    const fyEndMonth = await readFiscalYearEndMonth(ctx, legalEntityId);
    const period = ledgerPeriod(input.period, fyEndMonth);
    const spans = [{ from: period.from, to: period.to }];
    const eff = await effectiveBooksRegime(ctx, legalEntityId, period.to);
    const isIntl = isInternationalRegime(eff.regime);
    const books = isIntl
      ? { regime: eff.regime, mixedCharts: await hasMixedChartSpans(ctx, legalEntityId, eff.regime, spans) }
      : await statementsBooks(ctx, legalEntityId, period.to, spans);
    const regime = books.regime;
    const tagTouches521 = regime === 'tt99';
    const cashPrefixes: readonly string[] = isInternationalRegime(regime)
      ? [
          accountFor(regime, 'cash_on_hand'),
          accountFor(regime, 'bank_account'),
          accountFor(regime, 'cash_in_transit'),
        ]
      : regime === 'tt99'
        ? ['111', '112', '113']
        : ['111', '112'];
    const arPrefix = isInternationalRegime(regime) ? accountFor(regime, 'accounts_receivable') : '131';
    const apPrefix = isInternationalRegime(regime) ? accountFor(regime, 'accounts_payable') : '331';
    const depPrefixes: readonly string[] = isInternationalRegime(regime)
      ? [accountFor(regime, 'accumulated_depreciation'), accountFor(regime, 'accumulated_amortization')]
      : ['214'];
    const depExcludeDisposalPrefixes: readonly string[] = isInternationalRegime(regime)
      ? [accountFor(regime, 'fixed_assets'), accountFor(regime, 'intangible_assets')]
      : ['211', '213', '217'];
    const openDate = dayBeforeIso(period.from);

    const balQuery = b02SnapshotBalances(ctx, legalEntityId, period.from, period.to, tagTouches521, regime)
      .select(sql.lit('b02').as('part'))
      .unionAll(
        withFalseTouches521(balances(ctx, legalEntityId, null, openDate, false, [arPrefix], undefined, regime))
          .select(sql.lit('ar_open').as('part')),
      )
      .unionAll(
        withFalseTouches521(balances(ctx, legalEntityId, null, period.to, false, [arPrefix], undefined, regime))
          .select(sql.lit('ar_close').as('part')),
      )
      .unionAll(
        withFalseTouches521(balances(ctx, legalEntityId, null, openDate, false, [apPrefix], undefined, regime))
          .select(sql.lit('ap_open').as('part')),
      )
      .unionAll(
        withFalseTouches521(balances(ctx, legalEntityId, null, period.to, false, [apPrefix], undefined, regime))
          .select(sql.lit('ap_close').as('part')),
      )
      .unionAll(
        withFalseTouches521(balances(ctx, legalEntityId, period.from, period.to, true, depPrefixes, depExcludeDisposalPrefixes, regime))
          .select(sql.lit('dep').as('part')),
      );

    interface CashPnlSnapshotRow {
      balances: Array<BalanceRow & { part: string }>;
      cash_lines: RawCashLine[];
    }
    const { rows } = await sql<CashPnlSnapshotRow>`
      WITH bal AS (${balQuery})
      SELECT
        (SELECT coalesce(json_agg(json_build_object('part', b.part, 'account_code', b.account_code, 'party_id', b.party_id, 'reversal', b.reversal, 'debit', b.debit::text, 'credit', b.credit::text, 'touches_521', b.touches_521)), '[]'::json) FROM bal AS b) AS balances,
        ${cashEntriesSql(ctx, legalEntityId, period.from, period.to, cashPrefixes)} AS cash_lines
    `.execute(ctx.trx);

    const row = rows[0];
    if (!row) throw new Error('the cash-basis P&L snapshot returned no row');
    const byPart: Record<string, BalanceRow[]> = {};
    for (const { part, ...b } of row.balances) (byPart[part] ??= []).push(b);

    let accrualNetProfit: string;
    if (isInternationalRegime(regime)) {
      const tb = trialBalanceFromEntries(asEntries(byPart.b02 ?? [], period.from, legalEntityId, bookCurrency), {
        legalEntityId,
        from: period.from,
        to: period.to,
        bookCurrency,
        excludeAccountPrefixes: [accountFor(regime, 'pnl_summary')],
      });
      accrualNetProfit = buildInternationalIncomeStatement(regime, tb, { currency: bookCurrency }).profitBeforeTax;
    } else {
      const b02 = buildB02(
        asEntries(byPart.b02 ?? [], period.from, legalEntityId, bookCurrency),
        legalEntityId,
        period.from,
        period.to,
        bookCurrency,
        b02LinesFor(regime),
      );
      const profitCode = B02_ROLES[regime].profit;
      accrualNetProfit = b02.lines.find((l) => l.code === profitCode)?.amount ?? '0';
    }

    const cashPnl = buildCashBasisPnl(groupCashEntries(row.cash_lines ?? []), regime, bookCurrency);
    const bridge = buildAccrualToCashBridge({
      regime,
      accrualNetProfit,
      cashNetOperatingProfit: cashPnl.cashNetOperatingProfit,
      arOpening: sumNetBalance(byPart.ar_open ?? [], 'debit'),
      arClosing: sumNetBalance(byPart.ar_close ?? [], 'debit'),
      apOpening: sumNetBalance(byPart.ap_open ?? [], 'credit'),
      apClosing: sumNetBalance(byPart.ap_close ?? [], 'credit'),
      depreciationPeriod: sumNetBalance(byPart.dep ?? [], 'credit'),
    });

    return {
      period: period.period,
      from: period.from,
      to: period.to,
      regime,
      currency: bookCurrency,
      ...cashPnl,
      bridge,
      ...(books.mixedCharts ? { mixedCharts: true } : {}),
    };
  },
});

// Records one export of a period's financial statements after the file is built. It changes nothing: its audit row
// (the period) is the record of who took the statements out, and a failure stops the download. The HTKK XML of a
// year's statements (#920) also records its format and the warnings the file was made with; the Excel workbook
// records no format, as before.
export const STATEMENTS_EXPORT_FORMATS = ['htkk_bctc_xml', 'htkk_bctc_xml_b03'] as const;
export const statementsExport = defineCommand({
  name: 'finance.statements.export',
  input: zStatementsInput.extend({
    format: z.enum(STATEMENTS_EXPORT_FORMATS).optional(),
    warnings: z.array(z.string().max(40)).max(10).optional(),
  }),
  risk: 'R0',
  sideEffect: 'none',
  access: ALL,
  handler: async (ctx, input) => {
    ctx.audit({ period: input.period, ...(input.legalEntityId ? { legal_entity_id: input.legalEntityId } : {}), ...(input.format ? { format: input.format } : {}), ...(input.warnings ? { warnings: input.warnings } : {}) });
    return { ok: true as const };
  },
});
