// SPDX-License-Identifier: AGPL-3.0-only
// The rule of an OPEN bank statement line, as one SQL fragment (#8167): the line has no posted, unreversed bank voucher settling it (as its own line, as the counter line of a pair, or through an active bank_line_voucher_link, #8168), no posted, unreversed
// marketplace payout voucher naming it, and no pending voucher proposal naming it. It is the rule bankLineStates (bank-match.ts) applies to a batch of ids, written so a query can keep only open lines BEFORE it
// limits the rows: a limit applied first and an open check after it drops the lines past the first N from a period whose first N are all booked (the audit's row A7). The fragment is the predicate that
// finance.bank.open_lines and the month close's unbooked count (month-close.ts) carried inline; they now use this one, and apps/kernel/test/finance-bank-open-line.db.test.ts pins it to bankLineStates.
// `pendingCommands` is BANK_LINE_PENDING_COMMANDS (bank-match.ts), passed in because bank-match.ts imports this file.
import { sql, type RawBuilder, type SqlBool } from 'kysely';
import { VOUCHER_SOURCE } from './domain/cash-voucher.ts';
import { unreversedPayoutForLine } from './marketplace-payout-line.ts';
import { latestRevision } from './source-entry.ts';

// True when the bank line `lineAlias` has not been dismissed by a bank feed sync removal (e.g. Plaid /transactions/sync `removed`, #13072).
// Scoped by (org_id, legal_entity_id) rather than bank_account so remapping a bank_feed_account preserves dismissals.
export function notFeedRemovedBankLine(lineAlias: string): RawBuilder<SqlBool> {
  const col = (name: string) => sql.ref(`${lineAlias}.${name}`);
  return sql<SqlBool>`NOT EXISTS (
    SELECT 1 FROM ludy_finance.bank_feed_account bfa
    WHERE bfa.org_id = ${col('org_id')}
      AND bfa.legal_entity_id = ${col('legal_entity_id')}
      AND ${col('id')} = ANY (bfa.removed_line_ids)
  )`;
}

// True for the bank line `lineAlias` (a table alias of ludy_finance.bank_line with org_id and id) when nothing settles it, nothing waits on it, and no bank feed sync has dismissed it.
// Stored proposal payloads keep the UUID case sent by the caller (zId is z.uuid()), so the line id is matched without case.
export function openBankLine(lineAlias: string, pendingCommands: readonly string[]): RawBuilder<SqlBool> {
  const col = (name: string) => sql.ref(`${lineAlias}.${name}`);
  return sql<SqlBool>`(
    ${notFeedRemovedBankLine(lineAlias)}
    AND NOT EXISTS (
      SELECT 1 FROM ludy_finance.cash_voucher v
      JOIN ludy_finance.journal_entry e ON e.org_id = v.org_id AND e.source_id = v.id AND e.source_type = ${VOUCHER_SOURCE} AND e.reverses_entry_id IS NULL AND ${latestRevision('e')}
      WHERE v.org_id = ${col('org_id')} AND (v.bank_line_id = ${col('id')} OR v.counter_bank_line_id = ${col('id')})
        AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id))
    AND NOT EXISTS (
      SELECT 1 FROM ludy_finance.bank_line_voucher_link bl
      JOIN ludy_finance.journal_entry e ON e.org_id = bl.org_id AND e.source_id = bl.voucher_id AND e.source_type = ${VOUCHER_SOURCE} AND e.reverses_entry_id IS NULL AND ${latestRevision('e')}
      WHERE bl.org_id = ${col('org_id')} AND bl.bank_line_id = ${col('id')} AND bl.unlinked_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id))
    AND NOT ${unreversedPayoutForLine(lineAlias)}
    AND NOT EXISTS (
      SELECT 1 FROM ludy_kernel.proposal p
      WHERE p.org_id = ${col('org_id')} AND p.command IN (${sql.join(pendingCommands)}) AND p.status = 'pending'
        AND (pg_catalog.lower(p.payload->>'bankLineId') = pg_catalog.lower(${col('id')}::text) OR pg_catalog.lower(p.payload->>'counterBankLineId') = pg_catalog.lower(${col('id')}::text)))
  )`;
}
