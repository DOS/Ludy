// SPDX-License-Identifier: AGPL-3.0-only
// The settlements that are half reversed (#3329, option C of the Accounting PO; plan docs/plan/stock-and-marketplaces.md section 8.4): a settlement posts as one voucher per month of delivery and each
// voucher is reversed on its own, so a settlement can have some vouchers reversed and some still standing. The payout of such a settlement is refused until the rest is reversed too (settlementPosted),
// and the Sàn screen lists it with the count of months still standing ("đảo dở: còn N tháng chưa đảo") so the accountant finishes it. A settlement with every voucher reversed, or none, or a settlement that has
// been reversed by a reversal settlement, is not half reversed. Facts only, read from the books; the row policies keep it to the entities the caller may see.
import { sql, type RawBuilder, type SqlBool } from 'kysely';
import type { QueryContext } from '@ludy/kernel-runtime';
import { JOURNAL_VOUCHER_SOURCE } from './domain/journal-voucher.ts';
import { postingsOf } from './marketplace-settlement-months.ts';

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

// Standing settlement predicate (not a reversal and not reversed by a reversal settlement), scoped by org and optional entity.
export function standingSettlementWhere(orgId: string, legalEntityId: string | undefined): RawBuilder<SqlBool> {
  const entity = legalEntityId === undefined ? sql`TRUE` : sql`s.legal_entity_id = ${legalEntityId}::uuid`;
  return sql<SqlBool>`s.org_id = ${orgId}::uuid AND ${entity} AND s.reversal_of IS NULL AND NOT EXISTS (SELECT 1 FROM ludy_finance.channel_settlement r WHERE r.org_id = s.org_id AND r.legal_entity_id = s.legal_entity_id AND r.reversal_of = s.id)`;
}

// Flat voucher reversal status CTE over a `standing` CTE (`id`) so Postgres avoids deeply nested RLS SubPlans on journal_entry.
export function settlementVoucherStateCte(
  orgId: string,
  options: { leftJoinVouchers?: boolean; carryMetadata?: boolean } = {},
): RawBuilder<unknown> {
  const metadataCols = options.carryMetadata ? sql`s.legal_entity_id, s.platform, s.period_start, s.period_end,` : sql``;
  const metadataGroup = options.carryMetadata ? sql`, s.legal_entity_id, s.platform, s.period_start, s.period_end` : sql``;
  const voucherJoin = options.leftJoinVouchers ? sql`LEFT JOIN` : sql`JOIN`;
  return sql`voucher_state AS (
    SELECT s.id AS settlement_id,
           ${metadataCols}
           v.id AS voucher_id,
           v.settlement_month,
           (pg_catalog.count(o.id) > 0 AND pg_catalog.count(r.id) = pg_catalog.count(o.id)) AS reversed
    FROM standing s
    ${voucherJoin} ludy_finance.journal_voucher v
      ON v.org_id = ${orgId}::uuid AND v.settlement_id = s.id AND v.settlement_id IS NOT NULL
    LEFT JOIN ludy_finance.journal_entry o
      ON o.org_id = v.org_id
     AND o.source_type = ${JOURNAL_VOUCHER_SOURCE}
     AND o.source_id = v.id
     AND o.reverses_entry_id IS NULL
    LEFT JOIN ludy_finance.journal_entry r
      ON r.org_id = o.org_id
     AND r.reverses_entry_id = o.id
     AND r.reverses_entry_id IS NOT NULL
    GROUP BY s.id${metadataGroup}, v.id, v.settlement_month
  )`;
}

// Flat 2-stage voucher and monthly slot state CTEs over a `standing` CTE (`id`).
export function settlementSlotStateCte(orgId: string, options: { carryMetadata?: boolean } = {}): RawBuilder<unknown> {
  const metadataCols = options.carryMetadata ? sql`vs.legal_entity_id, vs.platform, vs.period_start, vs.period_end,` : sql``;
  const metadataGroup = options.carryMetadata ? sql`, vs.legal_entity_id, vs.platform, vs.period_start, vs.period_end` : sql``;
  return sql`${settlementVoucherStateCte(orgId, options.carryMetadata ? { carryMetadata: true } : {})},
  slot_state AS (
    SELECT vs.settlement_id,
           ${metadataCols}
           vs.settlement_month,
           pg_catalog.bool_or(NOT vs.reversed) AS has_live,
           pg_catalog.bool_or(vs.reversed) AS has_reversed
    FROM voucher_state vs
    GROUP BY vs.settlement_id${metadataGroup}, vs.settlement_month
  )`;
}

// HAVING predicate on `slot_state AS ss` for settlements with at least one unreplaced reversed month, at least one live voucher, and no live whole-settlement voucher.
export function halfReversedSlotHaving(): RawBuilder<SqlBool> {
  return sql<SqlBool>`NOT coalesce(pg_catalog.bool_or(ss.settlement_month IS NULL AND ss.has_live), false)
    AND coalesce(pg_catalog.bool_or(ss.settlement_month IS NOT NULL AND ss.has_reversed AND NOT ss.has_live), false)
    AND coalesce(pg_catalog.bool_or(ss.has_live), false)`;
}

export async function halfReversedSettlements(ctx: Pick<QueryContext, 'trx' | 'orgId'>, legalEntityId: string | undefined): Promise<HalfReversedSettlement[]> {
  // Standing settlements (not a reversal and not reversed by a reversal settlement, #5658) with at least one reversed month voucher that has no live replacement (monthly or whole-settlement, #3106, #5454, #5630)
  const candidates = (
    await sql<{ id: string; legal_entity_id: string; platform: string; period_start: string; period_end: string }>`
      WITH standing AS (
        SELECT s.id, s.legal_entity_id, s.platform, s.period_start, s.period_end
        FROM ludy_finance.channel_settlement s
        WHERE ${standingSettlementWhere(ctx.orgId, legalEntityId)}
      ),
      ${settlementSlotStateCte(ctx.orgId, { carryMetadata: true })}
      SELECT ss.settlement_id AS id, ss.legal_entity_id, ss.platform, ss.period_start::text, ss.period_end::text
      FROM slot_state ss
      GROUP BY ss.settlement_id, ss.legal_entity_id, ss.platform, ss.period_start, ss.period_end
      HAVING ${halfReversedSlotHaving()}
      ORDER BY ss.period_end DESC, ss.settlement_id LIMIT ${MAX_HALF_REVERSED}`.execute(ctx.trx)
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
