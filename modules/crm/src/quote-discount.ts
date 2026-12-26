// SPDX-License-Identifier: AGPL-3.0-only
// The optional discount threshold of an org's quotes (#11936, docs/plan/crm-quotes.md question O2): with none set (the default) nothing here applies. With one, a member's send of a quote
// whose discount is above it needs an owner's or an admin's approval of the draft as it stands. An approval names the draft's version, which every save raises, so an edit asks again.
// Deterministic: decimal strings through @ludy/l10n-vn, no model. The database holds the same rule on the send (ludy_crm.quote_discount_guard).
import type { MemberRole } from '@ludy/db';
import type { QuoteDiscountApproval } from '@ludy/kernel-contract';
import type { QueryContext } from '@ludy/kernel-runtime';
import { Decimal, money } from '@ludy/l10n-vn';
import { sql } from 'kysely';

export interface DiscountLine {
  quantity: string;
  unitPrice: string;
  discountPercent: string;
  optional: boolean;
}

// The discount percent of the quote when it is above the threshold, else null. Combines line-level discounts and any quote-level promo discount amount, before VAT:
// (sum(price x percent) + 100 x promoDiscountAmount) / sum(price), capped at 100%. The customer may take or leave each optional line (one switched off by default too), so this is the highest
// discount any non-empty choice of them gives: the mandatory lines plus each optional line (from most discounted down) that raises the ratio, or the single most-discounted optional line when
// there are no mandatory lines. The comparisons are exact (no division); the percent answered is rounded up to two decimals, so it never reads as equal to a threshold it is above.
export function discountAbove(lines: readonly DiscountLine[], threshold: string, promoDiscountAmount: string = '0'): string | null {
  const thresholdDec = money(threshold);
  if (thresholdDec.greaterThanOrEqualTo(100)) return null;
  const promo = Decimal.max(money(0), money(promoDiscountAmount));
  const promoWeighted = promo.times(100);
  let gross = money(0);
  let off = money(0);
  const add = (line: DiscountLine) => {
    const price = money(line.quantity).times(line.unitPrice);
    if (price.lessThanOrEqualTo(0)) return;
    gross = gross.plus(price);
    off = off.plus(price.times(line.discountPercent));
  };
  for (const line of lines) if (!line.optional) add(line);
  if (!gross.isZero()) {
    const optional = lines.filter((l) => l.optional).sort((a, b) => money(b.discountPercent).comparedTo(a.discountPercent));
    for (const line of optional) {
      if (!gross.times(line.discountPercent).greaterThan(off.plus(promoWeighted))) break;
      add(line);
    }
    const totalOff = off.plus(promoWeighted);
    if (!totalOff.greaterThan(gross.times(thresholdDec))) return null;
    const cappedOff = Decimal.min(totalOff, gross.times(100));
    // 0 is ROUND_UP in decimal.js.
    return cappedOff.dividedBy(gross).toDecimalPlaces(2, 0).toFixed();
  }
  let bestGross = money(0);
  let bestOff = money(0);
  for (const line of lines) {
    if (!line.optional) continue;
    const price = money(line.quantity).times(line.unitPrice);
    if (price.lessThanOrEqualTo(0)) continue;
    const totalOff = price.times(line.discountPercent).plus(promoWeighted);
    if (bestGross.isZero() || totalOff.times(bestGross).greaterThan(bestOff.times(price))) {
      bestGross = price;
      bestOff = totalOff;
    }
  }
  if (bestGross.isZero() || !bestOff.greaterThan(bestGross.times(thresholdDec))) return null;
  const cappedOff = Decimal.min(bestOff, bestGross.times(100));
  return cappedOff.dividedBy(bestGross).toDecimalPlaces(2, 0).toFixed();
}

// Where a quote stands against the org's threshold: null when it is not a draft, no threshold is set or its discount is not above it.
export async function quoteDiscountApproval(ctx: Pick<QueryContext, 'trx' | 'orgId'>, quoteId: string): Promise<QuoteDiscountApproval | null> {
  const row = await ctx.trx
    .selectFrom('ludy_crm.quote as q')
    .innerJoin('ludy_crm.quote_setting as s', 's.org_id', 'q.org_id')
    .select(['q.version', 'q.promo_discount_amount', 'q.discount_requested_version', 'q.discount_approved_version', 's.discount_approval_threshold_pct as threshold'])
    .where('q.org_id', '=', ctx.orgId)
    .where('q.id', '=', quoteId)
    .where('q.status', '=', 'draft')
    .where('s.discount_approval_threshold_pct', 'is not', null)
    .executeTakeFirst();
  if (!row || row.threshold === null) return null;
  const lines = await ctx.trx
    .selectFrom('ludy_crm.quote_line')
    .select(['quantity', 'unit_price', 'discount_percent', 'optional'])
    .where('org_id', '=', ctx.orgId)
    .where('quote_id', '=', quoteId)
    .where('kind', '=', 'item')
    .execute();
  const percent = discountAbove(
    lines.map((l) => ({ quantity: l.quantity ?? '0', unitPrice: l.unit_price ?? '0', discountPercent: l.discount_percent, optional: l.optional })),
    row.threshold,
    row.promo_discount_amount ?? '0',
  );
  if (percent === null) return null;
  return {
    percent,
    thresholdPercent: money(row.threshold).toFixed(),
    state: row.discount_approved_version === row.version ? 'approved' : row.discount_requested_version === row.version ? 'requested' : 'needed',
  };
}

// Whether this caller may not let the quote reach the customer yet. An owner or an admin sends any discount.
export const discountBlocks = (approval: QuoteDiscountApproval | null, role: MemberRole | null): boolean =>
  approval !== null && approval.state !== 'approved' && role !== 'owner' && role !== 'admin';

// The drafts a member asked about that still need an answer under the threshold set now, oldest first (a raised or removed threshold settles a request by itself). The same rule in SQL, so the
// limit counts only requests that can be answered.
export async function openDiscountRequests(ctx: Pick<QueryContext, 'trx' | 'orgId'>, limit: number): Promise<Array<{ id: string; deal_id: string; total: string; currency: string }>> {
  const { rows } = await sql<{ id: string; deal_id: string; total: string; currency: string }>`
    SELECT q.id, q.deal_id, q.total::text AS total, q.currency
    FROM ludy_crm.quote q
    JOIN ludy_crm.quote_setting s ON s.org_id = q.org_id
    WHERE q.org_id = ${ctx.orgId}::uuid AND q.status = 'draft' AND q.discount_requested_version IS NOT NULL
      AND q.discount_requested_version = q.version AND q.discount_approved_version IS DISTINCT FROM q.version
      AND s.discount_approval_threshold_pct IS NOT NULL
      AND s.discount_approval_threshold_pct < 100
      AND (SELECT CASE
                    WHEN pg_catalog.bool_or(NOT l.optional OR l.discount_percent > s.discount_approval_threshold_pct) THEN
                      COALESCE(pg_catalog.sum(CASE WHEN l.optional THEN GREATEST(l.quantity * l.unit_price * (l.discount_percent - s.discount_approval_threshold_pct), 0)
                                                   ELSE l.quantity * l.unit_price * (l.discount_percent - s.discount_approval_threshold_pct) END), 0)
                      + 100 * GREATEST(COALESCE(q.promo_discount_amount, 0), 0)
                    ELSE
                      COALESCE(pg_catalog.max(l.quantity * l.unit_price * (l.discount_percent - s.discount_approval_threshold_pct)) + 100 * GREATEST(COALESCE(q.promo_discount_amount, 0), 0), 0)
                  END
           FROM ludy_crm.quote_line l
           WHERE l.org_id = q.org_id AND l.quote_id = q.id AND l.kind = 'item' AND l.quantity > 0 AND l.unit_price > 0) > 0
    ORDER BY q.discount_requested_at, q.id
    LIMIT ${limit}`.execute(ctx.trx);
  return rows;
}
