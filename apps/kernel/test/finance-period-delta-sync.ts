// SPDX-License-Identifier: AGPL-3.0-only
import type pg from 'pg';

// Populates ludy_finance.period_balance_delta for entries inserted directly via admin SQL
// (bypassing post_journal_entry), matching the production invariant checked by period_balance_differences.
export async function syncPeriodBalanceDelta(client: pg.Client | pg.PoolClient, orgId: string, entryId?: string): Promise<void> {
  if (entryId !== undefined) {
    await client.query(
      `INSERT INTO ludy_finance.period_balance_delta (org_id, legal_entity_id, entry_id, account_code, period_month, debit, credit, line_count)
       SELECT l.org_id, l.legal_entity_id, l.entry_id, l.account_code, pg_catalog.date_trunc('month', j.entry_date)::date,
              pg_catalog.sum(l.debit), pg_catalog.sum(l.credit), pg_catalog.count(*)::int
       FROM ludy_finance.journal_line AS l
       JOIN ludy_finance.journal_entry AS j ON j.org_id = l.org_id AND j.id = l.entry_id
       WHERE l.org_id = $1::uuid AND l.entry_id = $2::uuid
       GROUP BY l.org_id, l.legal_entity_id, l.entry_id, l.account_code, pg_catalog.date_trunc('month', j.entry_date)::date
       ON CONFLICT (org_id, entry_id, account_code) DO NOTHING`,
      [orgId, entryId],
    );
    return;
  }
  await client.query(
    `INSERT INTO ludy_finance.period_balance_delta (org_id, legal_entity_id, entry_id, account_code, period_month, debit, credit, line_count)
     SELECT l.org_id, l.legal_entity_id, l.entry_id, l.account_code, pg_catalog.date_trunc('month', j.entry_date)::date,
            pg_catalog.sum(l.debit), pg_catalog.sum(l.credit), pg_catalog.count(*)::int
     FROM ludy_finance.journal_line AS l
     JOIN ludy_finance.journal_entry AS j ON j.org_id = l.org_id AND j.id = l.entry_id
     WHERE l.org_id = $1::uuid
     GROUP BY l.org_id, l.legal_entity_id, l.entry_id, l.account_code, pg_catalog.date_trunc('month', j.entry_date)::date
     ON CONFLICT (org_id, entry_id, account_code) DO NOTHING`,
    [orgId],
  );
}
