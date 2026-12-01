// SPDX-License-Identifier: AGPL-3.0-only
// The settlements that are half reversed (#3329, option C of the Accounting PO; plan docs/plan/stock-and-marketplaces.md section 8.4): a settlement posts as one voucher per month of delivery and each
// voucher is reversed on its own, so a settlement can have some vouchers reversed and some still standing. The payout of such a settlement is refused until the rest is reversed too (settlementPosted),
// and the Sàn screen lists it with the count of months still standing ("đảo dở: còn N tháng chưa đảo") so the accountant finishes it. A settlement with every voucher reversed, or none, or a settlement that has
// been reversed by a reversal settlement, is not half reversed. Facts only, read from the books; the row policies keep it to the entities the caller may see.
import { sql } from 'kysely';
import type { QueryContext } from '@ludy/kernel-runtime';
import { JOURNAL_VOUCHER_SOURCE } from './domain/journal-voucher.ts';
import { postingsOf } from './marketplace-settlement-months.ts';
import { reversedSource } from './source-entry.ts';

export interface HalfReversedSettlement {
  id: string;
  legalEntityId: string;
  platform: string;
  periodFrom: string;
  periodTo: string;
  // Month vouchers still standing and month vouchers reversed.
  standing: number;
  reversed: number;
}

const MAX_HALF_REVERSED = 200;

export async function halfReversedSettlements(ctx: Pick<QueryContext, 'trx' | 'orgId'>, legalEntityId: string | undefined): Promise<HalfReversedSettlement[]> {
  const entity = legalEntityId === undefined ? sql`TRUE` : sql`s.legal_entity_id = ${legalEntityId}::uuid`;
  // Standing settlements (not a reversal and not reversed by a reversal settlement, #5658) with at least one reversed month voucher that has no live replacement (monthly or whole-settlement, #3106, #5454, #5630)
  const candidates = (
    await sql<{ id: string; legal_entity_id: string; platform: string; period_start: string; period_end: string }>`
      SELECT s.id, s.legal_entity_id, s.platform, s.period_start::text, s.period_end::text
      FROM ludy_finance.channel_settlement s
      WHERE s.org_id = ${ctx.orgId}::uuid AND ${entity} AND s.reversal_of IS NULL
        AND NOT EXISTS (SELECT 1 FROM ludy_finance.channel_settlement r WHERE r.org_id = s.org_id AND r.legal_entity_id = s.legal_entity_id AND r.reversal_of = s.id)
        AND EXISTS (
          SELECT 1 FROM ludy_finance.journal_voucher v
          WHERE v.org_id = s.org_id AND v.settlement_id = s.id AND v.settlement_month IS NOT NULL
            AND ${reversedSource('v', JOURNAL_VOUCHER_SOURCE)}
            AND NOT EXISTS (
              SELECT 1 FROM ludy_finance.journal_voucher v_live
              WHERE v_live.org_id = v.org_id AND v_live.settlement_id = v.settlement_id
                AND (v_live.settlement_month = v.settlement_month OR v_live.settlement_month IS NULL)
                AND NOT ${reversedSource('v_live', JOURNAL_VOUCHER_SOURCE)}))
        -- ... and at least one that still stands (not reversed), so a settlement reversed in full never takes a place among the candidates.
        AND EXISTS (
          SELECT 1 FROM ludy_finance.journal_voucher v2
          WHERE v2.org_id = s.org_id AND v2.settlement_id = s.id
            AND NOT ${reversedSource('v2', JOURNAL_VOUCHER_SOURCE)})
      ORDER BY s.period_end DESC, s.id LIMIT ${MAX_HALF_REVERSED}`.execute(ctx.trx)
  ).rows;
  const postings = await postingsOf(ctx, candidates.map((c) => c.id));
  const out: HalfReversedSettlement[] = [];
  for (const c of candidates) {
    const p = postings.get(c.id) ?? [];
    const live = p.filter((x) => !x.reversed);
    // An unreversed whole-settlement voucher (month === null) stands for the entire settlement, matching settlementPosted and the live-slot trigger invariant.
    if (live.some((x) => x.month === null)) continue;
    const liveMonths = new Set(live.map((x) => x.month));
    const unreplacedReversed = new Set(p.filter((x) => x.reversed && x.month !== null && !liveMonths.has(x.month)).map((x) => x.month));
    const standing = live.length;
    const reversed = unreplacedReversed.size;
    if (standing === 0 || reversed === 0) continue;
    out.push({ id: c.id, legalEntityId: c.legal_entity_id, platform: c.platform, periodFrom: c.period_start, periodTo: c.period_end, standing, reversed });
    if (out.length >= MAX_HALF_REVERSED) break;
  }
  return out;
}
