// SPDX-License-Identifier: AGPL-3.0-only
// finance.fixed_assets.opening_check: the brought-forward depreciation of the register set against account 214 of the opening entry (#6792). Read only. For one legal entity it totals, per 214 account, what the
// register's brought-forward assets carry (an ended one too: it was in 214 at the opening date) and what the opening entry in force carries on that account (credit less debit), and lists the assets whose first
// month to post is not the month after that opening entry (registered against another opening date, or against an entry that is gone). Nothing is refused or changed: the accountant sees the difference, and the
// month close (month-close.ts) warns while there is one. The rules are in domain/opening-depreciation.ts.
import { sql } from 'kysely';
import { z } from 'zod';
import { zId, type FixedAssetOpeningCheck } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { openingDepreciationCheck, type BroughtForwardAsset, type OpeningDepreciationCheck } from './domain/opening-depreciation.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { openingEntryInForce } from './opening-balance.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

// The check for one legal entity, null when the register holds no asset with a brought-forward amount (nothing to reconcile, so no row on the screen and none in the month close).
export async function openingDepreciationFor(ctx: QueryContext, legalEntityId: string): Promise<OpeningDepreciationCheck | null> {
  const rows = await ctx.trx
    .selectFrom('ludy_finance.fixed_asset')
    .select(['id', 'name', 'accumulated_account', 'brought_forward_amount', 'brought_forward_months', sql<string>`pg_catalog.to_char(start_month, 'YYYY-MM-DD')`.as('start_month')])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('kind', '=', 'fixed_asset')
    .where('brought_forward_months', '>', 0)
    .orderBy('start_month')
    .orderBy('id')
    .limit(5000)
    .execute();
  if (rows.length === 0) return null;
  const assets: BroughtForwardAsset[] = rows.map((r) => ({
    id: r.id,
    name: r.name,
    accumulatedAccount: r.accumulated_account,
    amount: r.brought_forward_amount,
    broughtMonths: r.brought_forward_months,
    startMonth: r.start_month,
  }));
  const entry = await openingEntryInForce(ctx, legalEntityId);
  const byAccount = new Map<string, string>();
  if (entry) {
    const { rows: lines } = await sql<{ account_code: string; net_credit: string }>`
      SELECT l.account_code, pg_catalog.sum(l.credit - l.debit)::text AS net_credit
      FROM ludy_finance.journal_line l
      WHERE l.org_id = ${ctx.orgId}::uuid AND l.entry_id = ${entry.id}::uuid AND l.account_code LIKE '214%'
      GROUP BY l.account_code`.execute(ctx.trx);
    for (const l of lines) byAccount.set(l.account_code, l.net_credit);
  }
  return openingDepreciationCheck(assets, entry ? { entryDate: entry.entryDate, byAccount } : null);
}

export const fixedAssetOpeningCheckQuery = defineQuery({
  name: 'finance.fixed_assets.opening_check',
  input: z.object({ legalEntityId: zId.optional() }),
  access: ALL,
  handler: async (ctx, input): Promise<FixedAssetOpeningCheck | null> => openingDepreciationFor(ctx, await resolveLegalEntity(ctx, input.legalEntityId)),
});
