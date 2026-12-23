// SPDX-License-Identifier: AGPL-3.0-only
// finance.fixed_assets.opening_check: the brought-forward depreciation of the register set against account 214 of the opening entry (#6792). Read only. For one legal entity it totals, per 214 account, what the
// register's brought-forward assets carry (an ended one too: it was in 214 at the opening date) and what the opening entry in force carries on that account (credit less debit), and lists the assets whose first
// month to post is not the month after that opening entry (registered against another opening date, or against an entry that is gone). Nothing is refused or changed: the accountant sees the difference, and the
// month close (month-close.ts) warns while there is one. The rules are in domain/opening-depreciation.ts.
import { sql } from 'kysely';
import { z } from 'zod';
import { BF_214_MISMATCH, BF_OPENING_MOVED, zId, type FixedAssetOpeningCheck } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { booksOn, regimeOf } from './books.ts';
import { accountFor, isInternationalRegime } from './domain/account-map.ts';
import { canonical } from './domain/money.ts';
import { firstPostedMonth, type OpeningDepreciationCheck } from './domain/opening-depreciation.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { openingEntryInForce } from './opening-balance.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

// The check for one legal entity, null when the register holds no asset with a brought-forward amount (nothing to reconcile, so no row on the screen and none in the month close).
export async function openingDepreciationFor(ctx: QueryContext, legalEntityId: string): Promise<OpeningDepreciationCheck | null> {
  const { rows: registeredRows } = await sql<{ account: string; registered: string }>`
    SELECT coalesce(accumulated_account, '214') AS account,
           pg_catalog.sum(brought_forward_amount)::text AS registered
      FROM ludy_finance.fixed_asset
     WHERE org_id = ${ctx.orgId}::uuid
       AND legal_entity_id = ${legalEntityId}::uuid
       AND kind = 'fixed_asset'
       AND brought_forward_months > 0
     GROUP BY coalesce(accumulated_account, '214')`.execute(ctx.trx);
  if (registeredRows.length === 0) return null;

  const registered = new Map<string, ReturnType<typeof money>>();
  for (const r of registeredRows) {
    registered.set(r.account, money(r.registered));
  }

  const entry = await openingEntryInForce(ctx, legalEntityId);
  const byAccount = new Map<string, string>();
  if (entry) {
    const regime = regimeOf(await booksOn(ctx, legalEntityId, entry.entryDate));
    const accumFilter = isInternationalRegime(regime)
      ? sql`(${prefixConditionSql(sql.ref('l.account_code'), accountFor(regime, 'accumulated_depreciation'))} OR ${prefixConditionSql(sql.ref('l.account_code'), accountFor(regime, 'accumulated_amortization'))})`
      : prefixConditionSql(sql.ref('l.account_code'), '214');
    const { rows: lines } = await sql<{ account_code: string; net_credit: string }>`
      SELECT l.account_code, pg_catalog.sum(l.credit - l.debit)::text AS net_credit
      FROM ludy_finance.journal_line l
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.entry_id = ${entry.id}::uuid
        AND ${accumFilter}
      GROUP BY l.account_code`.execute(ctx.trx);
    for (const l of lines) byAccount.set(l.account_code, l.net_credit);
  }

  const codes = [...new Set([...registered.keys(), ...byAccount.keys()])].sort();
  const accounts = codes.map((account) => {
    const reg = registered.get(account) ?? money(0);
    const open = money(byAccount.get(account) ?? '0');
    return { account, registered: canonical(reg), opening: canonical(open), difference: canonical(reg.minus(open)) };
  });
  const differences: OpeningDepreciationCheck['differences'] = entry
    ? accounts.filter((r) => !money(r.difference).isZero()).map((r) => ({ code: BF_214_MISMATCH, ...r }))
    : [];

  const openingFrom = entry ? firstPostedMonth(entry.entryDate) : null;
  const scheduledFromExpr = sql<string>`pg_catalog.to_char((start_month + (brought_forward_months * interval '1 month'))::date, 'YYYY-MM')`;
  const { rows: movedRows } = await sql<{ id: string; name: string; scheduled_from: string }>`
    SELECT id, name, ${scheduledFromExpr} AS scheduled_from
      FROM ludy_finance.fixed_asset
     WHERE org_id = ${ctx.orgId}::uuid
       AND legal_entity_id = ${legalEntityId}::uuid
       AND kind = 'fixed_asset'
       AND brought_forward_months > 0
       ${openingFrom !== null ? sql`AND ${scheduledFromExpr} <> ${openingFrom}` : sql``}
     ORDER BY start_month, id`.execute(ctx.trx);
  const moved: OpeningDepreciationCheck['moved'] = movedRows.map((a) => ({
    code: BF_OPENING_MOVED,
    assetId: a.id,
    name: a.name,
    scheduledFrom: a.scheduled_from,
    openingFrom,
  }));

  return {
    openingDate: entry?.entryDate ?? null,
    accounts,
    differences,
    moved,
    open: differences.length + moved.length,
  };
}

export const fixedAssetOpeningCheckQuery = defineQuery({
  name: 'finance.fixed_assets.opening_check',
  input: z.object({ legalEntityId: zId.optional() }),
  access: ALL,
  handler: async (ctx, input): Promise<FixedAssetOpeningCheck | null> => openingDepreciationFor(ctx, await resolveLegalEntity(ctx, input.legalEntityId)),
});
