// SPDX-License-Identifier: AGPL-3.0-only
// The chart an entity keeps its books under on a date (issue #1403). The same rule the database applies to every journal
// line (ludy_finance.check_account_ref, 20261103020000 and 20270403010000), so the checks that come first in the app agree
// with the one that cannot be skipped.
import { sql } from 'kysely';
import { isAccountingRegime, type AccountingRegime } from '@ludy/kernel-contract';
import type { QueryContext } from '@ludy/kernel-runtime';

// The entity and the date a posting's accounts are checked for: the books row in force on that date picks the chart.
export interface BooksScope {
  legalEntityId: string;
  date: string;
}

export interface BooksOn {
  regime: string;
  version: string;
}

export interface BooksRow {
  regime: string;
  version: string;
  effectiveFrom: string;
}

// TT133 2026.1, the chart before the books rows existed and the one an entity without a row keeps.
export const TT133_BOOKS: BooksOn = { regime: 'tt133', version: '2026.1' };
export const isTt133Books = (books: BooksOn) => books.regime === TT133_BOOKS.regime && books.version === TT133_BOOKS.version;

/** The books row in force on `date` from an entity's rows, or TT133 2026.1 when none starts on or before `date`. */
export function booksFromRows(rows: readonly BooksRow[], date: string): BooksOn {
  let best: BooksRow | null = null;
  for (const row of rows) {
    if (row.effectiveFrom <= date && (best === null || row.effectiveFrom > best.effectiveFrom)) best = row;
  }
  return best ? { regime: best.regime, version: best.version } : TT133_BOOKS;
}

/** Reads every books row of a legal entity once so callers can resolve multiple dates without repeated queries. */
export async function entityBooksRows(ctx: Pick<QueryContext, 'trx' | 'orgId'>, legalEntityId: string): Promise<BooksRow[]> {
  const rows = await ctx.trx
    .selectFrom('ludy_finance.legal_entity_books')
    .select(['regime', 'chart_version', 'effective_from'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .orderBy('effective_from', 'desc')
    .execute();
  return rows.map((r) => ({ regime: r.regime, version: r.chart_version, effectiveFrom: String(r.effective_from).slice(0, 10) }));
}

// The chart an entity keeps its books under on a date: its books row in force (the newest that starts on or before the date), TT133 2026.1 when there is none (the only regime before the
// books rows existed).
export async function booksOn(ctx: Pick<QueryContext, 'trx' | 'orgId'>, legalEntityId: string, date: string): Promise<BooksOn> {
  const row = await ctx.trx
    .selectFrom('ludy_finance.legal_entity_books')
    .select(['regime', 'chart_version'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('effective_from', '<=', date)
    .orderBy('effective_from', 'desc')
    .limit(1)
    .executeTakeFirst();
  return row ? { regime: row.regime, version: row.chart_version } : TT133_BOOKS;
}

// Takes the entity's period_lock row FOR SHARE (ludy_finance.period_lock_share, 20270103030000) for the rest of the transaction. A books row is added
// under the same row FOR UPDATE (legal_entity_books_guard), so a switch of regime cannot commit between the moment a posting reads the books and the
// moment it commits: the switch waits for the posting, or the posting waits for the switch and then reads the new books. Every posting takes it first,
// with the entity already resolved, before the first read of the books. Commands only: a share lock is refused in a read-only transaction.
// It fails closed: on a database without the function (not fully migrated) the posting errors, it never goes ahead without the lock.
export async function lockBooks(ctx: Pick<QueryContext, 'trx'>, legalEntityId: string): Promise<void> {
  await sql`SELECT ludy_finance.period_lock_share(${legalEntityId}::uuid)`.execute(ctx.trx);
}

// The calendar day after a local date (yyyy-mm-dd), by the calendar and not the clock.
export function dayAfter(date: string): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

// Resolves effective books via the database helper ludy_finance.effective_books(org_id, entity_id, date).
export async function effectiveBooks(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  legalEntityId: string,
  date?: string | null,
): Promise<BooksOn> {
  const { rows } = await sql<{ regime: string; chart_version: string }>`
    SELECT regime, chart_version
      FROM ludy_finance.effective_books(${ctx.orgId}::uuid, ${legalEntityId}::uuid, ${date ?? null}::date)
  `.execute(ctx.trx);
  const row = rows[0];
  return row ? { regime: row.regime, version: row.chart_version } : TT133_BOOKS;
}

export function regimeOf(books: Pick<BooksOn, 'regime'> | string | null | undefined): AccountingRegime {
  const raw = typeof books === 'string' ? books : books?.regime;
  return raw && isAccountingRegime(raw) ? raw : 'tt133';
}

// The name of a regime in a message to a person.
export function regimeLabel(regime: string): string {
  switch (regime) {
    case 'tt99':
      return 'Thông tư 99';
    case 'tt133':
      return 'Thông tư 133';
    case 'us_gaap':
      return 'US GAAP';
    case 'uk_gaap':
      return 'UK GAAP';
    case 'ifrs_sme':
      return 'IFRS for SMEs';
    default:
      return regime;
  }
}
