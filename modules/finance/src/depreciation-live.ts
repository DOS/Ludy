// SPDX-License-Identifier: AGPL-3.0-only
// A depreciation line that still counts (#6715). `ludy_finance.depreciation_line` is append-only: when the journal entry
// of a month is reversed, the line stays, so a plain read of the table still counts a month the books no longer carry.
// Every read of the lines that answers "what is posted" (the register, the disposal voucher, the month and year-end
// checklists) keeps only the lines whose entry has no reversing entry. The monthly posting check reads all lines, because
// the table's unique key (org_id, asset_id, month) still holds a reversed month: it can name a reversed month, but it
// cannot post it again until that key is changed (a migration, left to the owner's decision).
import { sql, type RawBuilder, type SqlBool } from 'kysely';

// True for the line `alias` (a table name or alias with org_id and entry_id) when its entry has not been reversed. Say in
// SQL what the database's reversal rule says (one reversal per entry, linked by reverses_entry_id).
export function liveDepreciationLine(alias: string): RawBuilder<SqlBool> {
  const col = (name: string) => sql.ref(`${alias}.${name}`);
  return sql<SqlBool>`NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = ${col('org_id')} AND r.reverses_entry_id = ${col('entry_id')})`;
}
