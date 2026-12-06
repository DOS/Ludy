// SPDX-License-Identifier: AGPL-3.0-only
// The tie-out of the 01/GTGT working to the ledger (#6766). The working is built from the period's invoices and never reads the ledger; the ledger's 133 and 3331 are built from postings. Nothing compared them,
// so a manual journal on 133, or an invoice posted to a wrong VAT account, stayed invisible until an inspector asked why the return and the books differ. This reads, for the working's period, the turnover the ledger
// holds on each side and sets it beside the working's own figure:
// - input: the debit turnover of 133 (1331 goods and services, 1332 fixed assets) against the working's input VAT;
// - output: the credit turnover of 3331 (the sales posting credits 3331, a marketplace posting 33311) against the working's output VAT.
// Only entries in force count: an entry that was reversed, the reversal that undid it and the earlier revisions of a source are left out, as the working leaves out a voided invoice. The turnover is of one side of each
// account, so the period-end offset (Dr 3331 / Cr 133) is in neither figure. The difference is ledger less working; the screen links to the entries of the period to explain it. A read, nothing is written.
import { sql } from 'kysely';
import type { QueryContext } from '@ludy/kernel-runtime';
import type { VatLedgerTie } from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { canonical } from './domain/money.ts';
import { latestRevision } from './source-entry.ts';

const INPUT_VAT_PREFIX = '133';
const OUTPUT_VAT_PREFIX = '3331';

export async function ledgerVatTurnover(ctx: QueryContext, legalEntityId: string, from: string, to: string): Promise<{ input: string; output: string }> {
  const { rows } = await sql<{ input: string; output: string }>`
    SELECT coalesce(pg_catalog.sum(l.debit) FILTER (WHERE l.account_code LIKE ${`${INPUT_VAT_PREFIX}%`}), 0)::text AS input,
           coalesce(pg_catalog.sum(l.credit) FILTER (WHERE l.account_code LIKE ${`${OUTPUT_VAT_PREFIX}%`}), 0)::text AS output
      FROM ludy_finance.journal_line l
      JOIN ludy_finance.journal_entry e ON e.org_id = l.org_id AND e.id = l.entry_id
     WHERE l.org_id = ${ctx.orgId}::uuid
       AND l.legal_entity_id = ${legalEntityId}::uuid
       AND e.entry_date >= ${from}::date
       AND e.entry_date <= ${to}::date
       AND (l.account_code LIKE ${`${INPUT_VAT_PREFIX}%`} OR l.account_code LIKE ${`${OUTPUT_VAT_PREFIX}%`})
       AND e.reverses_entry_id IS NULL
       AND ${latestRevision('e')}
       AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)`.execute(ctx.trx);
  return { input: rows[0]?.input ?? '0', output: rows[0]?.output ?? '0' };
}

const line = (working: string, ledger: string) => ({ working: canonical(money(working)), ledger: canonical(money(ledger)), difference: canonical(money(ledger).minus(money(working))) });

// The tie-out of a period: the working's two VAT totals against the ledger's turnover.
export async function vatLedgerTie(ctx: QueryContext, legalEntityId: string, period: { from: string; to: string }, working: { input: string; output: string }): Promise<VatLedgerTie> {
  const ledger = await ledgerVatTurnover(ctx, legalEntityId, period.from, period.to);
  return { input: line(working.input, ledger.input), output: line(working.output, ledger.output) };
}
