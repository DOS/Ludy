// Ledger reports for a month, quarter or year (issue #321): finance.ledger.period answers the trial balance and the
// receivables and payables per party, finance.ledger.account the general ledger of one account, and
// finance.ledger.book all of them for the Excel workbook (GET /api/export/ledger.xlsx), whose download
// finance.ledger.export records, like finance.vat.export. The rules are pure functions in domain/ledger-reports.ts.
//
// Every posted entry counts, reversals included; the opening balance is every entry dated before the period.
import { sql, type SelectQueryBuilder } from 'kysely';
import { z } from 'zod';
import type { Database, MemberRole } from '@ludy/db';
import { zAccountCode, zId, zLedgerPeriod } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { mergeChart, type OrgAccountRow, type Tt133AccountRow } from './accounts.ts';
import type { BookExportUnit } from './book-export-chrome.ts';
import { fiscalYearEndMonthForPeriod, readFiscalYearEndMonth } from './fiscal-year.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import {
  PAYABLE_ACCOUNT,
  RECEIVABLE_ACCOUNT,
  Chart,
  accountLedger,
  ledgerPeriod,
  partyLedger,
  trialBalance,
  type AccountLedger,
  type AccountLedgerLine,
  type ChartAccount,
  type LedgerPeriod,
  type OpeningBalance,
  type PartyInfo,
  type PartyLedger,
  type PeriodLine,
  type TrialBalance,
} from './domain/ledger-reports.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

// More journal lines than this in one period is refused rather than cut short: a partial ledger is wrong.
export const LEDGER_LINE_LIMIT = 50_000;
// The most lines of one account an answer carries when a window is asked for (#8172).
export const LEDGER_ACCOUNT_PAGE_MAX = 500;

// The books of one legal entity (#1280): legalEntityId as in zLegalEntityChoice.
export const zLedgerPeriodInput = z.object({ period: zLedgerPeriod, legalEntityId: zId.optional() });

export interface LedgerReport {
  period: LedgerPeriod;
  trialBalance: TrialBalance;
  receivables: PartyLedger;
  payables: PartyLedger;
}

export interface AccountLedgerView extends Omit<AccountLedger, 'lines'> {
  period: LedgerPeriod;
  lines: Array<Omit<AccountLedgerLine, 'partyId'> & { partyName: string | null }>;
}

// Everything the workbook holds: the report, and the general ledger of every top-level account on the trial balance
// (each with its sub-accounts). `lines` is the number of journal lines of the period, for the export's audit row.
export interface LedgerBook extends LedgerReport {
  ledgers: AccountLedgerView[];
  lines: number;
  unit?: BookExportUnit;
}

interface LedgerData {
  period: LedgerPeriod;
  chart: ChartAccount[];
  opening: OpeningBalance[];
  lines: PeriodLine[];
  parties: Map<string, PartyInfo>;
}

// What the one statement of loadLedgerData answers: each part a JSON array, money and dates as text (a JSON number
// would lose a NUMERIC's digits in JavaScript; the text is what the driver returns for a NUMERIC or a date column).
interface LedgerDataRow {
  // The period has more lines than LEDGER_LINE_LIMIT, so the opening balance, the lines and the parties are left out (#5300).
  too_large: boolean;
  tt133: Tt133AccountRow[];
  own: OrgAccountRow[];
  opening: Array<{ account_code: string; party_id: string | null; debit: string | null; credit: string | null }>;
  // Each line as [id, entry_date, description, reverses_entry_id, invoice_series, invoice_number, line_no, account_code,
  // party_id, debit, credit]: an array, not an object, since a period may have tens of thousands of lines.
  lines: Array<[string, string, string, string | null, string | null, string | null, number, string, string | null, string, string]>;
  parties: Array<{ id: string; name: string; tax_code: string | null }>;
}

// The one account's view reads every line of each entry that touches the account, so that is what it counts, and the message says so (#8172).
const periodTooLarge = (accountView = false) =>
  new DomainError(
    'PERIOD_TOO_LARGE',
    422,
    accountView
      ? `Các bút toán có phát sinh trên tài khoản này trong kỳ có hơn ${LEDGER_LINE_LIMIT} dòng (tính cả các dòng của tài khoản khác trong cùng bút toán); hãy chọn kỳ ngắn hơn`
      : `Kỳ này có hơn ${LEDGER_LINE_LIMIT} dòng bút toán; hãy chọn kỳ ngắn hơn`,
  );

type OpeningRow = { account_code: string; party_id: string | null; debit: string; credit: string };
type OpeningBranch = SelectQueryBuilder<Database, never, OpeningRow>;

// Opening balances before `beforeDate` (always the 1st of a month, since ledger periods are months, quarters or years):
// non-131/331 accounts read the monthly rollup `period_balance_delta`, while 131/331 read `journal_line` by party
// (with duplicate parties folded onto the kept party), in one UNION ALL query so it stays inside the single snapshot statement (#365).
// When `accounts` is given (one account's ledger, #8172), only the matching branches and account codes are queried.
function openingBalances(ctx: QueryContext, legalEntityId: string, beforeDate: string, accounts?: readonly string[]): OpeningBranch {
  const kept = sql<string | null>`COALESCE(dp.duplicate_of, l.party_id)`;

  const nonPartyBranch = (codes?: readonly string[]): OpeningBranch => {
    let q = ctx.trx
      .selectFrom('ludy_finance.period_balance_delta as d')
      .select('d.account_code')
      .select((eb) => [
        sql<string | null>`NULL::uuid`.as('party_id'),
        eb.fn.sum<string>('d.debit').as('debit'),
        eb.fn.sum<string>('d.credit').as('credit'),
      ])
      .where('d.org_id', '=', ctx.orgId)
      .where('d.legal_entity_id', '=', legalEntityId)
      .where('d.period_month', '<', beforeDate);
    if (codes !== undefined) {
      q = q.where(sql<boolean>`d.account_code COLLATE pg_catalog.ucs_basic IN (${sql.join(codes)})`);
    } else {
      q = q.where(sql<boolean>`d.account_code NOT LIKE '131%'`).where(sql<boolean>`d.account_code NOT LIKE '331%'`);
    }
    return q.groupBy('d.account_code') as unknown as OpeningBranch;
  };

  const partyBranch = (prefix: '131' | '331', upper: '132' | '332', codes?: readonly string[]): OpeningBranch => {
    let q = ctx.trx
      .selectFrom('ludy_finance.journal_line as l')
      .innerJoin('ludy_finance.journal_entry as j', (join) => join.onRef('j.org_id', '=', 'l.org_id').onRef('j.id', '=', 'l.entry_id'))
      .leftJoin('ludy_kernel.party as dp', (join) => join.onRef('dp.org_id', '=', 'l.org_id').onRef('dp.id', '=', 'l.party_id'))
      .select('l.account_code')
      .select(kept.as('party_id'))
      .select((eb) => [eb.fn.sum<string>('l.debit').as('debit'), eb.fn.sum<string>('l.credit').as('credit')])
      .where('l.org_id', '=', ctx.orgId)
      .where('l.legal_entity_id', '=', legalEntityId);
    if (codes !== undefined) {
      q = q.where(sql<boolean>`l.account_code COLLATE pg_catalog.ucs_basic IN (${sql.join(codes)})`);
    } else {
      q = q
        .where(sql<boolean>`l.account_code COLLATE pg_catalog.ucs_basic >= ${sql.lit(prefix)}`)
        .where(sql<boolean>`l.account_code COLLATE pg_catalog.ucs_basic < ${sql.lit(upper)}`)
        .where('l.account_code', 'like', sql.lit(`${prefix}%`));
    }
    return q
      .where('j.org_id', '=', ctx.orgId)
      .where('j.legal_entity_id', '=', legalEntityId)
      .where('j.entry_date', '<', beforeDate)
      .groupBy(['l.account_code', kept]) as unknown as OpeningBranch;
  };

  if (accounts === undefined) {
    return nonPartyBranch().unionAll(partyBranch('131', '132')).unionAll(partyBranch('331', '332'));
  }

  const nonPartyCodes: string[] = [];
  const receivableCodes: string[] = [];
  const payableCodes: string[] = [];
  for (const code of accounts) {
    if (code.startsWith('131')) receivableCodes.push(code);
    else if (code.startsWith('331')) payableCodes.push(code);
    else nonPartyCodes.push(code);
  }

  const branches: OpeningBranch[] = [];
  if (nonPartyCodes.length > 0) branches.push(nonPartyBranch(nonPartyCodes));
  if (receivableCodes.length > 0) branches.push(partyBranch('131', '132', receivableCodes));
  if (payableCodes.length > 0) branches.push(partyBranch('331', '332', payableCodes));

  if (branches.length === 0) {
    return ctx.trx
      .selectFrom(
        sql<OpeningRow>`(SELECT NULL::text AS account_code, NULL::uuid AS party_id, '0'::numeric AS debit, '0'::numeric AS credit WHERE false)`.as('o'),
      )
      .select(['o.account_code', 'o.party_id', 'o.debit', 'o.credit']) as unknown as OpeningBranch;
  }

  let combined = branches[0]!;
  for (let i = 1; i < branches.length; i++) {
    combined = combined.unionAll(branches[i]!);
  }
  return combined;
}

// The chart, the opening balance, the period's lines and their parties in ONE statement (#365): a statement sees one
// snapshot even in the query's READ COMMITTED transaction, so an entry posted while the report reads is in all of it or
// in none (four statements could show a reversal in the period without the entry it undoes in the opening balance).
// The parts are typed Kysely queries; the statement around them only aggregates each into a JSON array. The lines are
// those of one legal entity (#1280); the chart and the parties are the org's.
async function loadLedgerData(ctx: QueryContext, periodText: string, legalEntityId: string, fiscalYearEndMonth?: number, accounts?: readonly string[]): Promise<LedgerData> {
  const period = ledgerPeriod(periodText, fiscalYearEndMonth ?? (await fiscalYearEndMonthForPeriod(ctx, periodText, legalEntityId)));
  // The org's whole chart (#319): the TT133 accounts and the org's sub-accounts, inactive ones included (posted lines
  // may name them). A sub-account's parent is its parent_code, so it rolls up into its parent like a TT133 account.
  const tt133 = ctx.trx.selectFrom('ludy_finance.account').select(['code', 'name', 'parent_code']);
  const own = ctx.trx.selectFrom('ludy_finance.org_account').select(['code', 'name', 'parent_code', 'root_code', 'active']).where('org_id', '=', ctx.orgId);

  // A line of a party marked as a duplicate (#887) counts under the party kept.
  const kept = sql<string | null>`COALESCE(dp.duplicate_of, l.party_id)`;

  // The opening balance: the debits and credits of every entry dated before the period, per account (and per party for 131/331).
  // One account's ledger (#8172): only the balances of that account and its sub-accounts are summed.
  const opening = openingBalances(ctx, legalEntityId, period.from, accounts);

  // The period's lines in posting order; the purchase invoice an entry records gives its reference. The aggregate
  // below orders them again, which is what guarantees the order; sorting here first keeps that second sort cheap.
  const lines = ctx.trx
    .selectFrom('ludy_finance.journal_entry as j')
    .innerJoin('ludy_finance.journal_line as l', (join) => join.onRef('l.org_id', '=', 'j.org_id').onRef('l.entry_id', '=', 'j.id'))
    .leftJoin('ludy_finance.purchase_document as d', (join) =>
      join.onRef('d.org_id', '=', 'j.org_id').onRef('d.id', '=', 'j.source_id').on('j.source_type', '=', 'finance.purchase_document'),
    )
    .leftJoin('ludy_kernel.party as dp', (join) => join.onRef('dp.org_id', '=', 'l.org_id').onRef('dp.id', '=', 'l.party_id'))
    .select(kept.as('party_id'))
    .select([
      'j.id',
      'j.entry_date',
      'j.created_at',
      'j.description',
      'j.reverses_entry_id',
      'd.invoice_series',
      'd.invoice_number',
      'l.line_no',
      'l.account_code',
      'l.debit',
      'l.credit',
    ])
    .where('j.org_id', '=', ctx.orgId)
    .where('j.legal_entity_id', '=', legalEntityId)
    .where('j.entry_date', '>=', period.from)
    .where('j.entry_date', '<=', period.to)
    // One account's ledger (#8172): only the entries that have a line on the account or a sub-account, every line of each, so the counter accounts come out as they do from the whole period.
    .$if(accounts !== undefined, (qb) => qb.where(sql<boolean>`EXISTS (SELECT 1 FROM ludy_finance.journal_line AS f WHERE f.org_id = j.org_id AND f.entry_id = j.id AND f.account_code IN (${sql.join(accounts ?? [])}))`))
    .orderBy('j.entry_date')
    .orderBy('j.created_at')
    .orderBy('j.id')
    .orderBy('l.line_no')
    .limit(LEDGER_LINE_LIMIT + 1);

  // The same entry filter for the probe, which counts the lines the statement would read. For one account that is every line of each entry touching it, not only the account's own lines: the counter-account
  // column of a line is the set of accounts on the other side of its entry, so those lines are what the answer is built from and what the limit must bound (#8172). Counting only the account's own lines
  // would let any number of other lines through.
  const accountEntries =
    accounts === undefined
      ? sql``
      : sql`AND EXISTS (SELECT 1 FROM ludy_finance.journal_line AS f WHERE f.org_id = j.org_id AND f.entry_id = j.id AND f.account_code IN (${sql.join(accounts)}))`;

  // The parties the opening balance and the lines name.
  const parties = ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'name', 'tax_code'])
    .where('org_id', '=', ctx.orgId)
    .where('id', 'in', sql<string>`(SELECT party_id FROM opening WHERE party_id IS NOT NULL UNION SELECT party_id FROM lines WHERE party_id IS NOT NULL)`);

  // The limit is decided INSIDE the one statement (#5300, and the test of #365 holds that a report reads in one statement): `probe` counts the period's lines up to one past the limit, without
  // the sort or the JSON, and a period over the limit leaves `lines`, `parties` and the opening balance unread (a CTE nothing reads is not run), so the refusal is cheap even at 50,000 lines: the
  // opening balance of a late period sums every earlier line of the entity (about 50,000 lines and 500,000 buffer hits on the test's ledger without statistics), work a refused report must not do.
  const { rows } = await sql<LedgerDataRow>`
    WITH opening AS ${opening},
    probe AS (
      SELECT count(*) AS n FROM (
        SELECT 1 FROM ludy_finance.journal_entry AS j
        INNER JOIN ludy_finance.journal_line AS l ON l.org_id = j.org_id AND l.entry_id = j.id
        WHERE j.org_id = ${ctx.orgId} AND j.legal_entity_id = ${legalEntityId} AND j.entry_date >= ${period.from} AND j.entry_date <= ${period.to}
          ${accountEntries}
        LIMIT ${LEDGER_LINE_LIMIT + 1}
      ) AS counted
    ),
    lines AS ${lines}
    SELECT
      (SELECT n > ${LEDGER_LINE_LIMIT} FROM probe) AS too_large,
      (SELECT coalesce(json_agg(json_build_object('code', a.code, 'name', a.name, 'parent_code', a.parent_code)), '[]') FROM ${tt133} AS a) AS tt133,
      (SELECT coalesce(json_agg(json_build_object('code', a.code, 'name', a.name, 'parent_code', a.parent_code, 'root_code', a.root_code, 'active', a.active)), '[]')
         FROM ${own} AS a) AS own,
      (SELECT CASE WHEN (SELECT n FROM probe) > ${LEDGER_LINE_LIMIT} THEN '[]'::json
         ELSE (SELECT coalesce(json_agg(json_build_object('account_code', o.account_code, 'party_id', o.party_id, 'debit', o.debit::text, 'credit', o.credit::text)
                                        ORDER BY o.account_code), '[]')
               FROM opening AS o) END) AS opening,
      (SELECT CASE WHEN (SELECT n FROM probe) > ${LEDGER_LINE_LIMIT} THEN '[]'::json
         ELSE (SELECT coalesce(json_agg(json_build_array(r.id, r.entry_date::text, r.description, r.reverses_entry_id, r.invoice_series, r.invoice_number,
                                                         r.line_no, r.account_code, r.party_id, r.debit::text, r.credit::text)
                                        ORDER BY r.entry_date, r.created_at, r.id, r.line_no), '[]')
               FROM lines AS r) END) AS lines,
      (SELECT CASE WHEN (SELECT n FROM probe) > ${LEDGER_LINE_LIMIT} THEN '[]'::json
         ELSE (SELECT coalesce(json_agg(json_build_object('id', p.id, 'name', p.name, 'tax_code', p.tax_code)), '[]') FROM ${parties} AS p) END) AS parties
  `.execute(ctx.trx);
  const data = rows[0];
  if (!data) throw new Error('the ledger statement returned no row');
  // The count on the loaded lines stays as it was: the probe and the lines are one statement, so it cannot disagree, but it is the check the rest of the code was written against.
  if (data.too_large || data.lines.length > LEDGER_LINE_LIMIT) {
    throw periodTooLarge(accounts !== undefined);
  }

  const chart = [...mergeChart(data.tt133, data.own).values()]
    .map((a) => ({ code: a.code, name: a.name, parentCode: a.parentCode }))
    .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  const partyInfo = new Map<string, PartyInfo>();
  for (const p of data.parties) partyInfo.set(p.id, { name: p.name, taxCode: p.tax_code });

  return {
    period,
    chart,
    opening: data.opening.map((o) => ({ accountCode: o.account_code, partyId: o.party_id, debit: o.debit ?? '0', credit: o.credit ?? '0' })),
    lines: data.lines.map(([id, entryDate, description, reversesEntryId, invoiceSeries, invoiceNumber, lineNo, accountCode, partyId, debit, credit]) => ({
      entryId: id,
      entryDate,
      reference: invoiceNumber ? `${invoiceSeries ? `${invoiceSeries}-` : ''}${invoiceNumber}` : null,
      description,
      reversal: reversesEntryId !== null,
      lineNo,
      accountCode,
      partyId,
      debit,
      credit,
    })),
    parties: partyInfo,
  };
}

// The trial balance of a fiscal year, for the HTKK statements (#920). A year can hold more lines than the reports
// load (LEDGER_LINE_LIMIT), and a filing cannot choose a shorter period, so the year's lines are summed per account
// and party in SQL instead: trialBalance only adds debits and credits up and nets them per party, so one summed row
// per (account, party) gives the same balance as every line. The chart, the opening balance and the sums are read in
// ONE statement, as in loadLedgerData (#365).
export async function yearTrialBalance(ctx: QueryContext, year: number, legalEntityId: string, fiscalYearEndMonth?: number): Promise<TrialBalance> {
  const fyEndMonth = fiscalYearEndMonth ?? (await readFiscalYearEndMonth(ctx, legalEntityId));
  const period = ledgerPeriod(String(year), fyEndMonth);
  const tt133 = ctx.trx.selectFrom('ludy_finance.account').select(['code', 'name', 'parent_code']);
  const own = ctx.trx.selectFrom('ludy_finance.org_account').select(['code', 'name', 'parent_code', 'root_code', 'active']).where('org_id', '=', ctx.orgId);
  const kept = sql<string | null>`COALESCE(dp.duplicate_of, l.party_id)`;
  const yearSums = ctx.trx
    .selectFrom('ludy_finance.journal_line as l')
    .innerJoin('ludy_finance.journal_entry as j', (join) => join.onRef('j.org_id', '=', 'l.org_id').onRef('j.id', '=', 'l.entry_id'))
    .leftJoin('ludy_kernel.party as dp', (join) => join.onRef('dp.org_id', '=', 'l.org_id').onRef('dp.id', '=', 'l.party_id'))
    .select('l.account_code')
    .select(kept.as('party_id'))
    .select((eb) => [eb.fn.sum<string>('l.debit').as('debit'), eb.fn.sum<string>('l.credit').as('credit')])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.legal_entity_id', '=', legalEntityId)
    .where('j.org_id', '=', ctx.orgId)
    .where('j.legal_entity_id', '=', legalEntityId)
    .where('j.entry_date', '>=', period.from)
    .where('j.entry_date', '<=', period.to)
    .groupBy(['l.account_code', kept]);
  const json = (alias: string) =>
    sql.raw(
      `coalesce(json_agg(json_build_object('account_code', ${alias}.account_code, 'party_id', ${alias}.party_id, 'debit', ${alias}.debit::text, 'credit', ${alias}.credit::text) ORDER BY ${alias}.account_code), '[]')`,
    );
  type Sum = { account_code: string; party_id: string | null; debit: string | null; credit: string | null };
  const { rows } = await sql<{ tt133: Tt133AccountRow[]; own: OrgAccountRow[]; opening: Sum[]; year: Sum[] }>`
    SELECT
      (SELECT coalesce(json_agg(json_build_object('code', a.code, 'name', a.name, 'parent_code', a.parent_code)), '[]') FROM ${tt133} AS a) AS tt133,
      (SELECT coalesce(json_agg(json_build_object('code', a.code, 'name', a.name, 'parent_code', a.parent_code, 'root_code', a.root_code, 'active', a.active)), '[]')
         FROM ${own} AS a) AS own,
      (SELECT ${json('o')} FROM ${openingBalances(ctx, legalEntityId, period.from)} AS o) AS opening,
      (SELECT ${json('y')} FROM ${yearSums} AS y) AS year
  `.execute(ctx.trx);
  const data = rows[0];
  if (!data) throw new Error('the trial balance statement returned no row');
  const chart = [...mergeChart(data.tt133, data.own).values()]
    .map((a) => ({ code: a.code, name: a.name, parentCode: a.parentCode }))
    .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  const opening = data.opening.map((o) => ({ accountCode: o.account_code, partyId: o.party_id, debit: o.debit ?? '0', credit: o.credit ?? '0' }));
  // Each (account, party) sum as one line of the year; only its account, party and amounts are read.
  const lines: PeriodLine[] = data.year.map((y, i) => ({
    entryId: `sum-${i}`,
    entryDate: period.to,
    reference: null,
    description: '',
    reversal: false,
    lineNo: i,
    accountCode: y.account_code,
    partyId: y.party_id,
    debit: y.debit ?? '0',
    credit: y.credit ?? '0',
  }));
  return trialBalance(chart, opening, lines);
}

function report(data: LedgerData): LedgerReport {
  return {
    period: data.period,
    trialBalance: trialBalance(data.chart, data.opening, data.lines),
    receivables: partyLedger(data.chart, data.opening, data.lines, RECEIVABLE_ACCOUNT, data.parties),
    payables: partyLedger(data.chart, data.opening, data.lines, PAYABLE_ACCOUNT, data.parties),
  };
}

function ledgerView(data: LedgerData, accountCode: string): AccountLedgerView {
  const ledger = accountLedger(data.chart, data.opening, data.lines, accountCode);
  return {
    period: data.period,
    ...ledger,
    lines: ledger.lines.map(({ partyId, ...line }) => ({ ...line, partyName: partyId ? (data.parties.get(partyId)?.name ?? null) : null })),
  };
}

// Every account's lines of one legal entity for a period, from the same single statement as the other reports, for a book that groups them itself (the household's S2c expense detail, #2517):
// the book and the ledger read one snapshot and cannot disagree. `account` is the general ledger of `accountCode` from that same statement, so a book can take its revenue and its expenses from one ledger state.
export async function periodLinesOf(ctx: QueryContext, period: string, legalEntityId: string, accountCode: string): Promise<{ period: LedgerPeriod; lines: PeriodLine[]; account: AccountLedgerView }> {
  const data = await loadLedgerData(ctx, period, legalEntityId);
  return { period: data.period, lines: data.lines, account: ledgerView(data, accountCode) };
}

// The chart, the opening balance and the period's lines of one legal entity from the single ledger statement, for a book that works on several accounts' own balances (the household's S2e cash book, #2517).
export async function periodDataOf(ctx: QueryContext, period: string, legalEntityId: string): Promise<{ period: LedgerPeriod; chart: ChartAccount[]; opening: OpeningBalance[]; lines: PeriodLine[] }> {
  const { period: p, chart, opening, lines } = await loadLedgerData(ctx, period, legalEntityId);
  return { period: p, chart, opening, lines };
}

// The general ledger of one account (and its sub-accounts) of one legal entity for a period, for a book that is a view of it (the household's sales book, #2517): the same read as
// finance.ledger.account, so the book and the ledger cannot disagree.
export async function accountLedgerOf(ctx: QueryContext, period: string, legalEntityId: string, accountCode: string): Promise<AccountLedgerView> {
  const data = await loadLedgerData(ctx, period, legalEntityId);
  return ledgerView(data, accountCode);
}

export const ledgerPeriodQuery = defineQuery({
  name: 'finance.ledger.period',
  input: zLedgerPeriodInput,
  access: ALL,
  handler: async (ctx, input): Promise<LedgerReport> => report(await loadLedgerData(ctx, input.period, await resolveLegalEntity(ctx, input.legalEntityId))),
});

// The general ledger of one account as the account tab shows it (#8172): `lines` is the window asked for (every line when no `limit` is given, as before), `total` the number of lines of the whole account. The opening
// balance, the turnover, the closing balance and each line's running balance are worked out on the whole account before the window is cut, so a window shows the figures the full list showed.
export interface AccountLedgerPage extends AccountLedgerView {
  total: number;
  offset: number;
}

const unknownAccount = (accountCode: string) => new DomainError('UNKNOWN_ACCOUNT', 422, `Tài khoản ${accountCode} không có trong hệ thống tài khoản của tổ chức`);

// The codes a ledger of `accountCode` covers: the account and its sub-accounts at any depth, by the chart, or null when the chart has no such account.
function accountCodesWithin(chart: readonly ChartAccount[], accountCode: string): string[] | null {
  if (!chart.some((a) => a.code === accountCode)) return null;
  const tree = new Chart(chart);
  return chart.filter((a) => tree.within(a.code, accountCode)).map((a) => a.code).sort();
}

// The org's chart as loadLedgerData reads it (the TT133 accounts and the org's sub-accounts, inactive ones included), read on its own to find which accounts the ledger of one account covers.
async function chartOf(ctx: QueryContext): Promise<ChartAccount[]> {
  const tt133 = await ctx.trx.selectFrom('ludy_finance.account').select(['code', 'name', 'parent_code']).execute();
  const own = await ctx.trx.selectFrom('ludy_finance.org_account').select(['code', 'name', 'parent_code', 'root_code', 'active']).where('org_id', '=', ctx.orgId).execute();
  return [...mergeChart(tt133, own).values()].map((a) => ({ code: a.code, name: a.name, parentCode: a.parentCode })).sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
}

const sameCodes = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((code, i) => code === b[i]);

// The period's data for one account: only its balances and the entries that touch it are read, so a click on an account tab no longer loads every account's lines. The chart is read first to know the account set and
// the statement returns the chart again; if the two differ (an account was added between them) the read is repeated with the set the statement saw, so the figures are never those of a stale set. After three
// tries it falls back to the whole period, which is always right.
async function loadAccountData(ctx: QueryContext, period: string, legalEntityId: string, accountCode: string): Promise<LedgerData> {
  let codes = accountCodesWithin(await chartOf(ctx), accountCode);
  if (codes === null) throw unknownAccount(accountCode);
  for (let attempt = 0; attempt < 3; attempt++) {
    const data = await loadLedgerData(ctx, period, legalEntityId, undefined, codes);
    const seen = accountCodesWithin(data.chart, accountCode);
    if (seen === null) throw unknownAccount(accountCode);
    if (sameCodes(seen, codes)) return data;
    codes = seen;
  }
  return loadLedgerData(ctx, period, legalEntityId);
}

export const ledgerAccountQuery = defineQuery({
  name: 'finance.ledger.account',
  input: zLedgerPeriodInput.extend({ accountCode: zAccountCode, offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(LEDGER_ACCOUNT_PAGE_MAX).optional() }),
  access: ALL,
  handler: async (ctx, input): Promise<AccountLedgerPage> => {
    const data = await loadAccountData(ctx, input.period, await resolveLegalEntity(ctx, input.legalEntityId), input.accountCode);
    const view = ledgerView(data, input.accountCode);
    const offset = input.offset ?? 0;
    return { ...view, total: view.lines.length, offset, lines: view.lines.slice(offset, input.limit === undefined ? undefined : offset + input.limit) };
  },
});

// The whole workbook's content in one read: read by the Excel export only, so it is not in the oRPC contract.
export const ledgerBookQuery = defineQuery({
  name: 'finance.ledger.book',
  input: zLedgerPeriodInput.extend({ fiscalYearEndMonth: z.number().int().min(1).max(12).optional() }),
  access: ALL,
  handler: async (ctx, input): Promise<LedgerBook> => {
    if (input.fiscalYearEndMonth !== undefined && ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Không thể tự chọn tháng kết thúc năm tài chính');
    }
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const data = await loadLedgerData(ctx, input.period, legalEntityId, input.fiscalYearEndMonth);
    const entityRow = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['name', 'tax_code'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', legalEntityId)
      .executeTakeFirst();
    const base = report(data);
    const ledgers = base.trialBalance.rows.filter((row) => row.level === 0).map((row) => ledgerView(data, row.accountCode));
    const unit: BookExportUnit | undefined = entityRow ? { name: entityRow.name, taxCode: entityRow.tax_code } : undefined;
    return { ...base, ledgers, lines: data.lines.length, ...(unit ? { unit } : {}) };
  },
});

// Records one Excel export of a period's ledger reports after the workbook is built. It changes nothing: its audit
// row is the record, with the period and the number of journal lines, never their content. Same roles as the reports.
export const ledgerExport = defineCommand({
  name: 'finance.ledger.export',
  input: zLedgerPeriodInput.extend({ lines: z.number().int().nonnegative().max(LEDGER_LINE_LIMIT) }),
  risk: 'R0',
  sideEffect: 'none',
  access: ALL,
  handler: async (ctx, input) => {
    ctx.audit({ period: input.period, lines: input.lines, ...(input.legalEntityId ? { legal_entity_id: input.legalEntityId } : {}) });
    return { ok: true as const };
  },
});
