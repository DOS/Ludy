// SPDX-License-Identifier: AGPL-3.0-only
// The day-by-day movement of the cash accounts (111 for VN, 1000 for Global) of one legal entity (#6769), the read behind the negative-cash warning on a cash payment (cash-voucher.ts) and the month-close item (month-close.ts). One row
// per account and day with an entry, debits less credits, entries and their reversals both counted as the ledger holds them; the rules over it are pure (domain/cash-balance.ts).
import { sql } from 'kysely';
import { isInternationalRegime, type AccountingRegime } from '@ludy/kernel-contract';
import type { QueryContext } from '@ludy/kernel-runtime';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { accountFor } from './domain/account-map.ts';
import type { DailyCash } from './domain/cash-balance.ts';
import { effectiveBooksRegime } from './statements-regime.ts';

const CASH_ACCOUNT = '111';

/** Cash-on-hand account prefix for daily cash movement reads by active regime ('1000' for Global, '111' for VN). */
export function cashAccountPrefixFor(regime: AccountingRegime): string {
  return isInternationalRegime(regime) ? accountFor(regime, 'cash_on_hand') : CASH_ACCOUNT;
}

// `account`: one exact cash account (as a voucher names it); `prefix`: explicit cash account prefix; `regime`: pre-resolved books regime (avoids re-reading effective_books); absent: every cash-on-hand account for the entity's active regime (111 for VN, 1000 for Global). `upTo`: entries dated on or before that day; absent: all of them (a payment dated early also moves every later day).
export async function dailyCashNets(
  ctx: QueryContext,
  legalEntityId: string,
  opts: { account?: string; prefix?: string; upTo?: string; regime?: AccountingRegime } = {},
): Promise<DailyCash[]> {
  const cashPrefix =
    opts.account === undefined
      ? (opts.prefix ?? cashAccountPrefixFor(opts.regime ?? (await effectiveBooksRegime(ctx, legalEntityId, opts.upTo ?? null)).regime))
      : CASH_ACCOUNT;
  let query = ctx.trx
    .selectFrom('ludy_finance.journal_line as l')
    .innerJoin('ludy_finance.journal_entry as j', (join) => join.onRef('j.org_id', '=', 'l.org_id').onRef('j.id', '=', 'l.entry_id'))
    .select(['l.account_code'])
    .select(sql<string>`pg_catalog.to_char(j.entry_date, 'YYYY-MM-DD')`.as('day'))
    .select(sql<string>`pg_catalog.sum(l.debit - l.credit)::text`.as('net'))
    .where('l.org_id', '=', ctx.orgId)
    .where('l.legal_entity_id', '=', legalEntityId)
    .where('j.org_id', '=', ctx.orgId)
    .where('j.legal_entity_id', '=', legalEntityId)
    .groupBy(['l.account_code', 'j.entry_date'])
    .orderBy('l.account_code')
    .orderBy('j.entry_date');
  query =
    opts.account !== undefined
      ? query.where(sql<boolean>`l.account_code COLLATE pg_catalog.ucs_basic = ${opts.account}`)
      : query.where(prefixConditionSql(sql.ref('l.account_code'), cashPrefix));
  if (opts.upTo !== undefined) query = query.where('j.entry_date', '<=', opts.upTo);
  const rows = await query.execute();
  return rows.map((r) => ({ account: r.account_code, day: r.day, net: r.net }));
}
