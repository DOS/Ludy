// SPDX-License-Identifier: AGPL-3.0-only
// finance.advance.list (#6916, slice 1; #12381 Global parity): the staff advances (tam ung, account 141 under VN TT133/TT99 or 1130 under international regimes) still open per person for ONE legal entity as of a day, read only. Nothing is posted, settled or stored, no model is called, and no HR table
// (ludy_hr) is read: only the entity's own ledger. Circular 133/2016/TT-BTC Art. 21 keeps the account per person and per advance and sets no day count (domain/advance.ts), so `daysOpen` is a plain number to show.
// - Balance per person = debit minus credit of the lines on the regime's employee_advances account (141 or 1130) and its sub-accounts through the day, under the person kept when a party is marked as a duplicate (#887, as #6886 reads it). A reversal entry carries mirror
//   lines, so a reversed advance nets out of the balance.
// - The oldest unsettled advance is found in the database over all of the person's lines in date order (First In, First Out: the first debit whose running total passes the person's credits, window functions, no row limit); an
//   entry that was reversed (by a reversal dated through the day) and the reversal entries are left out of that stream, so a mistaken advance that was reversed never reads as the settlement of an older one.
// - Separate figures, never in the list: the balance of lines that name no person, and the persons whose balance is a credit.
// Cost (performance is on the review checklist): one aggregate over journal_line by (org_id, legal_entity_id, account_code prefix, entry_date <= day) grouped by person, one for the separate figures, and one window pass over the
// employee advance lines of the listed persons only. Bounded: at most STAFF_ADVANCES_PERSONS_MAX persons (the largest balances first); one row more than the bound tells it was hit and the answer is `truncated`.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  STAFF_ADVANCES_PERSONS_MAX,
  zStaffAdvancesInput,
  type AccountingRegime,
  type StaffAdvances,
  type StaffAdvancesInput,
} from '@ludy/kernel-contract';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { accountFor } from './domain/account-map.ts';
import { buildStaffAdvances } from './domain/advance.ts';
import { canonical } from './domain/money.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';
import { effectiveBooksRegime } from './statements-regime.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export function staffAdvanceAccountForRegime(regime: AccountingRegime): string {
  return accountFor(regime, 'employee_advances');
}

export async function staffAdvances(ctx: QueryContext, input: StaffAdvancesInput): Promise<StaffAdvances> {
  const entity = await resolveLegalEntity(ctx, input.legalEntityId);
  const today = await databaseToday(ctx.trx);
  const asOf = input.asOf !== undefined && input.asOf < today ? input.asOf : today;
  const { regime } = await effectiveBooksRegime(ctx, entity, asOf);
  const advanceAccount = staffAdvanceAccountForRegime(regime);

  // The balance of every person (the kept party of a duplicate) and of the lines that name nobody, in one statement.
  const kept = sql`coalesce(dp.duplicate_of, l.party_id)`;
  const { rows: summaryRows } = await sql<{
    unnamed: string | null;
    over_count: string;
    over_total: string | null;
    open_people: Array<{ party_id: string; name: string; balance: string }>;
  }>`
    WITH grouped AS (
      SELECT ${kept} AS party_id, sum(l.debit) - sum(l.credit) AS balance
      FROM ludy_finance.journal_line l
      JOIN ludy_finance.journal_entry j ON j.org_id = l.org_id AND j.id = l.entry_id
      LEFT JOIN ludy_kernel.party dp ON dp.org_id = l.org_id AND dp.id = l.party_id
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.legal_entity_id = ${entity}::uuid
        AND ${prefixConditionSql(sql.ref('l.account_code'), advanceAccount)}
        AND j.entry_date <= ${asOf}::date
      GROUP BY ${kept}
    ),
    figures AS (
      SELECT
        sum(g.balance) FILTER (WHERE g.party_id IS NULL)::text AS unnamed,
        count(*) FILTER (WHERE g.party_id IS NOT NULL AND g.balance < 0)::text AS over_count,
        sum(-g.balance) FILTER (WHERE g.party_id IS NOT NULL AND g.balance < 0)::text AS over_total
      FROM grouped g
    ),
    open_rows AS (
      SELECT g.party_id::text AS party_id, p.name, g.balance::text AS balance, g.balance AS balance_num
      FROM grouped g
      JOIN ludy_kernel.party p ON p.org_id = ${ctx.orgId}::uuid AND p.id = g.party_id
      WHERE g.party_id IS NOT NULL AND g.balance > 0
      ORDER BY g.balance DESC, p.name, g.party_id
      LIMIT ${STAFF_ADVANCES_PERSONS_MAX + 1}
    )
    SELECT
      f.unnamed,
      f.over_count,
      f.over_total,
      COALESCE(
        (SELECT json_agg(json_build_object('party_id', o.party_id, 'name', o.name, 'balance', o.balance) ORDER BY o.balance_num DESC, o.name, o.party_id) FROM open_rows o),
        '[]'::json
      ) AS open_people
    FROM figures f`.execute(ctx.trx);
  const f = summaryRows[0];
  const openRows = f?.open_people ?? [];
  const truncated = openRows.length > STAFF_ADVANCES_PERSONS_MAX;
  const people = openRows.slice(0, STAFF_ADVANCES_PERSONS_MAX);

  // The oldest advance not yet settled of each listed person, First In, First Out, in the database over ALL of the person's lines (no row limit, so no person is cut): the first debit whose running total of debits passes the
  // person's total credits. The entries reversed through the day and the reversal entries are left out (they net to zero), so a mistaken advance that was reversed never reads as the settlement of an older one.
  const oldest = new Map<string, string>();
  if (people.length > 0) {
    const found = await sql<{ party_id: string; oldest: string }>`
      SELECT s.party_id, pg_catalog.min(s.entry_date)::text AS oldest
      FROM (
        SELECT ${kept} AS party_id, j.entry_date, l.debit,
          sum(l.debit) OVER (PARTITION BY ${kept} ORDER BY j.entry_date, j.id, l.line_no) AS cum_debit,
          sum(l.credit) OVER (PARTITION BY ${kept}) AS total_credit
        FROM ludy_finance.journal_line l
        JOIN ludy_finance.journal_entry j ON j.org_id = l.org_id AND j.id = l.entry_id
        LEFT JOIN ludy_kernel.party dp ON dp.org_id = l.org_id AND dp.id = l.party_id
        WHERE l.org_id = ${ctx.orgId}::uuid AND l.legal_entity_id = ${entity}::uuid AND ${prefixConditionSql(sql.ref('l.account_code'), advanceAccount)} AND j.entry_date <= ${asOf}::date
          AND ${kept} = ANY(${sql.val(people.map((p) => p.party_id))}::uuid[])
          AND j.reverses_entry_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = j.org_id AND r.reverses_entry_id = j.id AND r.entry_date <= ${asOf}::date)
      ) s
      WHERE s.debit > 0 AND s.cum_debit > s.total_credit
      GROUP BY s.party_id`.execute(ctx.trx);
    for (const row of found.rows) oldest.set(row.party_id, row.oldest);
  }

  const built = buildStaffAdvances(people.map((p) => ({ partyId: p.party_id, name: p.name, balance: p.balance, oldestDate: oldest.get(p.party_id) ?? null })), asOf);
  return {
    asOf,
    legalEntityId: entity,
    persons: built.persons,
    total: built.total,
    unnamed: canonical(new Decimal(f?.unnamed ?? '0')),
    overSettled: { count: Number(f?.over_count ?? '0'), total: canonical(new Decimal(f?.over_total ?? '0')) },
    truncated,
  };
}

export const financeAdvanceListQuery = defineQuery({
  name: 'finance.advance.list',
  input: zStaffAdvancesInput,
  access: ALL,
  handler: (ctx, input) => staffAdvances(ctx, input),
});
