// SPDX-License-Identifier: AGPL-3.0-only
// What a platform's payout makes of a bank line (#2516): a bank line of the platform's transfer settles at most one payout, and a line a payout has posted or proposed is not free for a bank voucher.
// Apart from bank-match.ts (which imports this file, not the other way) because the bank voucher's check and the payout's own check ask the same question.
import { sql, type RawBuilder, type SqlBool } from 'kysely';
import { MARKETPLACE_PAYOUT_COMMAND } from '@ludy/kernel-contract';
import type { QueryContext } from '@ludy/kernel-runtime';
import { JOURNAL_VOUCHER_SOURCE } from './domain/journal-voucher.ts';
import { reversedSource } from './source-entry.ts';

// True when a posted, unreversed marketplace payout voucher names the bank line `lineAlias` (table alias with org_id and id).
export function unreversedPayoutForLine(lineAlias: string): RawBuilder<SqlBool> {
  const col = (name: string) => sql.ref(`${lineAlias}.${name}`);
  return sql<SqlBool>`EXISTS (
    SELECT 1 FROM ludy_finance.journal_voucher j
    WHERE j.org_id = ${col('org_id')} AND j.payout_bank_line_id = ${col('id')}
      AND NOT ${reversedSource('j', JOURNAL_VOUCHER_SOURCE)}
  )`;
}

export type PayoutOfLine = { state: 'posted'; voucherId: string } | { state: 'proposed'; proposalId: string } | null;

// The payout voucher that names the line and whose entry is not reversed, else a pending payout proposal that names it, else null. With `reversedToo`, a payout voucher whose entry was reversed counts as
// well: the database allows one payout voucher per line for good (20261231150000), so the payout's own check must refuse a line that held one, though a bank voucher may take it again.
export async function payoutOfBankLine(ctx: QueryContext, bankLineId: string, options: { reversedToo?: boolean } = {}): Promise<PayoutOfLine> {
  let query = ctx.trx.selectFrom('ludy_finance.journal_voucher as j').select('j.id').where('j.org_id', '=', ctx.orgId).where('j.payout_bank_line_id', '=', bankLineId);
  if (!options.reversedToo) query = query.where(sql<boolean>`NOT ${reversedSource('j', JOURNAL_VOUCHER_SOURCE)}`);
  const posted = await query.executeTakeFirst();
  if (posted) return { state: 'posted', voucherId: posted.id };
  const proposed = await ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('command', '=', MARKETPLACE_PAYOUT_COMMAND)
    .where('status', '=', 'pending')
    // The id in a stored proposal keeps the case it was given (zId is z.uuid()), so both sides are lowered.
    .where(sql<string>`lower(payload->>'bankLineId')`, '=', bankLineId.toLowerCase())
    .orderBy('created_at')
    .executeTakeFirst();
  return proposed ? { state: 'proposed', proposalId: proposed.id } : null;
}

// The posted payout vouchers (entry not reversed) that name any of the lines, for the bank screen's line states.
export async function payoutVouchersOfLines(ctx: QueryContext, bankLineIds: readonly string[]): Promise<{ id: string; number: number; bankLineId: string }[]> {
  if (bankLineIds.length === 0) return [];
  const rows = await ctx.trx
    .selectFrom('ludy_finance.journal_voucher as j')
    .select(['j.id', 'j.number', 'j.payout_bank_line_id'])
    .where('j.org_id', '=', ctx.orgId)
    .where('j.payout_bank_line_id', 'in', [...bankLineIds])
    .where(sql<boolean>`NOT ${reversedSource('j', JOURNAL_VOUCHER_SOURCE)}`)
    .execute();
  return rows.flatMap((r) => (r.payout_bank_line_id ? [{ id: r.id, number: r.number, bankLineId: r.payout_bank_line_id }] : []));
}
