// SPDX-License-Identifier: AGPL-3.0-only
// The day-by-day movement of the cash accounts (111) of one legal entity (#6769), the read behind the negative-cash warning on a cash payment (cash-voucher.ts) and the month-close item (month-close.ts). One row
// per account and day with an entry, debits less credits, entries and their reversals both counted as the ledger holds them; the rules over it are pure (domain/cash-balance.ts).
import { sql } from 'kysely';
import type { QueryContext } from '@ludy/kernel-runtime';
import { prefixConditionSql } from './account-prefix-sql.ts';
import type { DailyCash } from './domain/cash-balance.ts';

const CASH_ACCOUNT = '111';

// `account`: one cash account (as a voucher names it); absent: every account of 111. `upTo`: entries dated on or before that day; absent: all of them (a payment dated early also moves every later day).
export async function dailyCashNets(ctx: QueryContext, legalEntityId: string, opts: { account?: string; upTo?: string } = {}): Promise<DailyCash[]> {
  let query = ctx.trx
    .selectFrom('ludy_finance.journal_line as l')
    .innerJoin('ludy_finance.journal_entry as j', (join) => join.onRef('j.org_id', '=', 'l.org_id').onRef('j.id', '=', 'l.entry_id'))
    .select(['l.account_code'])
    .select(sql<string>`pg_catalog.to_char(j.entry_date, 'YYYY-MM-DD')`.as('day'))
    .select(sql<string>`pg_catalog.sum(l.debit - l.credit)::text`.as('net'))
    .where('l.org_id', '=', ctx.orgId)
    .where('l.legal_entity_id', '=', legalEntityId)
    .groupBy(['l.account_code', 'j.entry_date'])
    .orderBy('l.account_code')
    .orderBy('j.entry_date');
  query =
    opts.account !== undefined
      ? query.where(sql<boolean>`l.account_code COLLATE pg_catalog.ucs_basic = ${opts.account}`)
      : query.where(prefixConditionSql(sql.ref('l.account_code'), CASH_ACCOUNT));
  if (opts.upTo !== undefined) query = query.where('j.entry_date', '<=', opts.upTo);
  const rows = await query.execute();
  return rows.map((r) => ({ account: r.account_code, day: r.day, net: r.net }));
}
