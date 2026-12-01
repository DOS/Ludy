// SPDX-License-Identifier: AGPL-3.0-only
// The facts behind the finance coworker's one line on the Sàn screen (#2516 slice E, plan docs/plan/stock-and-marketplaces.md section 8.4), read by code from the books and the stored
// settlements, never from a model: how many stored settlements still wait to be posted (slice A's `journal_voucher.settlement_id` and, since slice C1, `settlement_month` are the posting link), what the
// platforms still owe (131) and the fees whose invoice has not come (1388), the last two being the sums of slice D's balance rows over the platforms that owe (a negative balance, an overpaid platform or a reversed payout, is not waiting and is never netted against another platform's debt). Read only and the same scope as the balance: the row policies
// keep it to the entities the caller may see. No platform name, order, buyer or bank data is in the answer.
import { sql } from 'kysely';
import { zMarketplaceBalanceInput, type MarketplaceFacts } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money, sum, toMoney } from '@ludy/l10n-vn';
import type { BooksRow } from './books.ts';
import { loadMarketplaceBalance } from './marketplace-balance.ts';
import { halfReversedSlotHaving, settlementSlotStateCte, standingSettlementWhere } from './marketplace-half-reversed.ts';
import { postingsOf, settlementMonthsFor, settlementPosted } from './marketplace-settlement-months.ts';
import { offeredMonths, separateReturnCached } from './marketplace-settlement-vat.ts';
import type { SettlementVatRate } from './marketplace-settlement-posting.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

async function settlementsHalfReversedCount(ctx: Pick<QueryContext, 'trx' | 'orgId'>, legalEntityId: string | undefined): Promise<number> {
  // Flat 2-stage aggregation avoids deeply nested RLS SubPlans (14+ table refs) timing out under un-analyzed bulk sets while preserving exact whole-settlement and monthly slot semantics.
  const { rows } = await sql<{ n: string }>`
    WITH standing AS MATERIALIZED (
      SELECT s.id
      FROM ludy_finance.channel_settlement s
      WHERE ${standingSettlementWhere(ctx.orgId, legalEntityId)}
    ),
    ${settlementSlotStateCte(ctx.orgId)}
    SELECT pg_catalog.count(*)::text AS n
    FROM (
      SELECT ss.settlement_id
      FROM slot_state ss
      GROUP BY ss.settlement_id
      HAVING ${halfReversedSlotHaving()}
    ) half_reversed`.execute(ctx.trx);
  return Number(rows[0]?.n ?? 0);
}

export const marketplaceFacts = defineQuery({
  name: 'finance.marketplace.facts',
  input: zMarketplaceBalanceInput,
  access: ALL,
  handler: async (ctx, input): Promise<MarketplaceFacts> => {
    const balance = await loadMarketplaceBalance(ctx, input.legalEntityId);
    // The settlements that stand (not reversed, not itself a reversal). A settlement posts as one voucher per month of delivery (#2516 rework, slice C1), so what waits is read from its months.
    const entity = input.legalEntityId === undefined ? sql`TRUE` : sql`s.legal_entity_id = ${input.legalEntityId}::uuid`;
    const standing = (
      await sql<{ id: string; legal_entity_id: string; period_end: string }>`
        SELECT s.id, s.legal_entity_id, s.period_end::text FROM ludy_finance.channel_settlement s
        WHERE s.org_id = ${ctx.orgId}::uuid AND ${entity} AND s.reversal_of IS NULL
          AND NOT EXISTS (SELECT 1 FROM ludy_finance.channel_settlement r WHERE r.org_id = s.org_id AND r.legal_entity_id = s.legal_entity_id AND r.reversal_of = s.id)
          -- A settlement with a payout voucher waits for nothing (it counts in neither number), so the history of paid settlements is not read each time.
          AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_voucher p WHERE p.org_id = s.org_id AND p.payout_settlement_id = s.id)`.execute(ctx.trx)
    ).rows;
    const ids = standing.map((s) => s.id);
    const months = await settlementMonthsFor(ctx, standing.map((s) => ({ id: s.id, periodEnd: s.period_end })));
    const postings = await postingsOf(ctx, ids);
    // Waiting to be posted: no live voucher (either never posted or reversed in full, #3106) and either a month to post or sales that wait for their delivery day (a settlement of zero net has nothing to post). Waiting for the platform's transfer to be
    // recorded: the posting stands and there is no payout voucher yet (a reversed payout counts as a payout voucher: it is not posted again).
    let toPost = 0;
    let toMatch = 0;
    const vatMemo = new Map<string, SettlementVatRate | null>();
    const booksCache = new Map<string, Promise<BooksRow[]>>();
    for (const s of standing) {
      const m = months.get(s.id) ?? { months: [], waiting: 0 };
      const p = postings.get(s.id) ?? [];
      const hasLivePosting = p.some((x) => !x.reversed);
      // A settlement with no live voucher waits to be posted when a month has something to post (known with the VAT rates: #4303 S3b) or its sales wait for a delivery day.
      const offered = !hasLivePosting && m.waiting === 0 ? await offeredMonths(ctx, s.legal_entity_id, m.months, await separateReturnCached(ctx, s.legal_entity_id, s.period_end, booksCache), vatMemo) : { months: m.months };
      if (!hasLivePosting && (offered.months.length > 0 || m.waiting > 0)) toPost += 1;
      if (settlementPosted(p)) toMatch += 1;
    }
    return {
      settlementsToPost: toPost,
      payoutsToMatch: toMatch,
      settlementsHalfReversed: await settlementsHalfReversedCount(ctx, input.legalEntityId),
      awaitingPayout: toMoney(sum(balance.rows.map((r) => money(r.awaitingPayout)).filter((v) => v.gt(0)))),
      feesAwaitingInvoice: toMoney(sum(balance.rows.map((r) => money(r.feesAwaitingInvoice)).filter((v) => v.gt(0)))),
    };
  },
});

export const marketplaceFactsQueries = [marketplaceFacts];
