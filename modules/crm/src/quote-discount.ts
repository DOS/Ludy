// SPDX-License-Identifier: AGPL-3.0-only
// The optional discount threshold of an org's quotes (#11936, docs/plan/crm-quotes.md question O2): with none set (the default) nothing here applies. With one, a member's send of a quote
// whose discount is above it needs an owner's or an admin's approval of the draft as it stands. An approval names the draft's version, which every save raises, so an edit asks again.
// Deterministic: decimal strings through @ludy/l10n-vn, no model. The database holds the same rule on the send (ludy_crm.quote_discount_guard).
import type { MemberRole } from '@ludy/db';
import type { QuoteDiscountApproval } from '@ludy/kernel-contract';
import type { QueryContext } from '@ludy/kernel-runtime';
import { Decimal, money, type DecimalValue } from '@ludy/l10n-vn';
import { sql } from 'kysely';

export interface DiscountLine {
  quantity: string;
  unitPrice: string;
  discountPercent: string;
  optional: boolean;
}

export interface DiscountPromo {
  kind: 'percent' | 'fixed';
  value: string;
  maxDiscountAmount?: string | null | undefined;
}

const HUNDRED = money(100);

function maxLinePercent(
  lines: readonly DiscountLine[],
  thresholdDec: DecimalValue,
  rateOf: (line: DiscountLine) => DecimalValue,
  fixedBonus: DecimalValue,
): string | null {
  const bonusWeighted = fixedBonus.times(HUNDRED);
  let gross = money(0);
  let off = money(0);
  const add = (line: DiscountLine, rate: DecimalValue) => {
    const price = money(line.quantity).times(line.unitPrice);
    if (price.lessThanOrEqualTo(0)) return;
    gross = gross.plus(price);
    off = off.plus(price.times(rate));
  };
  for (const line of lines) if (!line.optional) add(line, rateOf(line));
  if (!gross.isZero()) {
    const optional = lines
      .filter((l) => l.optional)
      .map((line) => ({ line, rate: rateOf(line) }))
      .sort((a, b) => b.rate.comparedTo(a.rate));
    for (const { line, rate } of optional) {
      if (!gross.times(rate).greaterThan(off.plus(bonusWeighted))) break;
      add(line, rate);
    }
    const totalOff = off.plus(bonusWeighted);
    if (!totalOff.greaterThan(gross.times(thresholdDec))) return null;
    const cappedOff = Decimal.min(totalOff, gross.times(HUNDRED));
    // 0 is ROUND_UP in decimal.js.
    return cappedOff.dividedBy(gross).toDecimalPlaces(2, 0).toFixed();
  }
  let bestGross = money(0);
  let bestOff = money(0);
  for (const line of lines) {
    if (!line.optional) continue;
    const price = money(line.quantity).times(line.unitPrice);
    if (price.lessThanOrEqualTo(0)) continue;
    const totalOff = price.times(rateOf(line)).plus(bonusWeighted);
    if (bestGross.isZero() || totalOff.times(bestGross).greaterThan(bestOff.times(price))) {
      bestGross = price;
      bestOff = totalOff;
    }
  }
  if (bestGross.isZero() || !bestOff.greaterThan(bestGross.times(thresholdDec))) return null;
  const cappedOff = Decimal.min(bestOff, bestGross.times(HUNDRED));
  return cappedOff.dividedBy(bestGross).toDecimalPlaces(2, 0).toFixed();
}

// The discount percent of the quote when it is above the threshold, else null. Combines line-level discounts and any quote-level promo code terms
// (recomputed for every valid optional-line choice just as customer acceptance does), before VAT, capped at 100%.
// - No promo: each line's rate is discountPercent.
// - Fixed promo: fixed bonus is min(value, maxDiscountAmount), capped by chosen subtotal (100% effective cap).
// - Percent promo p: each line's uncapped effective rate is d + p * (100 - d) / 100; if maxDiscountAmount is set, both the uncapped percent-promo rate
//   and the maxDiscountAmount-capped rate must exceed the threshold.
// Comparisons are exact (no division); the percent answered is rounded up to two decimals so it never reads as equal to a threshold it is above.
export function discountAbove(
  lines: readonly DiscountLine[],
  threshold: string,
  promo: DiscountPromo | null = null,
): string | null {
  const thresholdDec = money(threshold);
  if (thresholdDec.greaterThanOrEqualTo(HUNDRED)) return null;
  if (!promo) {
    return maxLinePercent(lines, thresholdDec, (l) => money(l.discountPercent), money(0));
  }
  if (promo.kind === 'fixed') {
    const raw = money(promo.value);
    const limited = promo.maxDiscountAmount != null ? Decimal.min(raw, money(promo.maxDiscountAmount)) : raw;
    const fixed = Decimal.max(money(0), limited);
    return maxLinePercent(lines, thresholdDec, (l) => money(l.discountPercent), fixed);
  }
  const p = Decimal.min(HUNDRED, Decimal.max(money(0), money(promo.value)));
  const uncapped = maxLinePercent(
    lines,
    thresholdDec,
    (l) => {
      const d = money(l.discountPercent);
      return d.plus(p.times(HUNDRED.minus(d)).dividedBy(HUNDRED));
    },
    money(0),
  );
  if (uncapped === null) return null;
  if (promo.maxDiscountAmount == null) return uncapped;
  const cap = Decimal.max(money(0), money(promo.maxDiscountAmount));
  const capped = maxLinePercent(lines, thresholdDec, (l) => money(l.discountPercent), cap);
  if (capped === null) return null;
  return Decimal.min(money(uncapped), money(capped)).toFixed();
}

// Where a quote stands against the org's threshold: null when it is not a draft, no threshold is set or its discount is not above it.
export async function quoteDiscountApproval(ctx: Pick<QueryContext, 'trx' | 'orgId'>, quoteId: string): Promise<QuoteDiscountApproval | null> {
  const row = await ctx.trx
    .selectFrom('ludy_crm.quote as q')
    .innerJoin('ludy_crm.quote_setting as s', 's.org_id', 'q.org_id')
    .leftJoin('ludy_crm.promo_code as p', (join) => join.onRef('p.org_id', '=', 'q.org_id').onRef('p.id', '=', 'q.promo_code_id'))
    .select([
      'q.version',
      'q.promo_discount_amount',
      'q.discount_requested_version',
      'q.discount_approved_version',
      's.discount_approval_threshold_pct as threshold',
      'p.discount_kind as promo_kind',
      'p.discount_value as promo_value',
      'p.max_discount_amount as promo_max',
    ])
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
  const promo: DiscountPromo | null =
    row.promo_kind === 'percent' || row.promo_kind === 'fixed'
      ? { kind: row.promo_kind, value: row.promo_value ?? '0', maxDiscountAmount: row.promo_max }
      : money(row.promo_discount_amount ?? '0').greaterThan(0)
        ? { kind: 'fixed', value: row.promo_discount_amount }
        : null;
  const percent = discountAbove(
    lines.map((l) => ({ quantity: l.quantity ?? '0', unitPrice: l.unit_price ?? '0', discountPercent: l.discount_percent, optional: l.optional })),
    row.threshold,
    promo,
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
    LEFT JOIN ludy_crm.promo_code p ON p.org_id = q.org_id AND p.id = q.promo_code_id
    WHERE q.org_id = ${ctx.orgId}::uuid AND q.status = 'draft' AND q.discount_requested_version IS NOT NULL
      AND q.discount_requested_version = q.version AND q.discount_approved_version IS DISTINCT FROM q.version
      AND s.discount_approval_threshold_pct IS NOT NULL
      AND s.discount_approval_threshold_pct < 100
      AND (
        CASE
          WHEN p.discount_kind = 'percent' THEN
            (SELECT COALESCE(pg_catalog.sum(
                      CASE WHEN l.optional THEN GREATEST(l.quantity * l.unit_price * ((l.discount_percent + LEAST(GREATEST(p.discount_value, 0), 100) * (100 - l.discount_percent) / 100) - s.discount_approval_threshold_pct), 0)
                           ELSE l.quantity * l.unit_price * ((l.discount_percent + LEAST(GREATEST(p.discount_value, 0), 100) * (100 - l.discount_percent) / 100) - s.discount_approval_threshold_pct) END), 0)
             FROM ludy_crm.quote_line l
             WHERE l.org_id = q.org_id AND l.quote_id = q.id AND l.kind = 'item' AND l.quantity > 0 AND l.unit_price > 0) > 0
            AND (
              p.max_discount_amount IS NULL
              OR (SELECT CASE
                           WHEN pg_catalog.bool_or(NOT l.optional OR l.discount_percent > s.discount_approval_threshold_pct) THEN
                             COALESCE(pg_catalog.sum(CASE WHEN l.optional THEN GREATEST(l.quantity * l.unit_price * (l.discount_percent - s.discount_approval_threshold_pct), 0)
                                                          ELSE l.quantity * l.unit_price * (l.discount_percent - s.discount_approval_threshold_pct) END), 0)
                             + 100 * GREATEST(p.max_discount_amount, 0)
                           ELSE
                             COALESCE(pg_catalog.max(l.quantity * l.unit_price * (l.discount_percent - s.discount_approval_threshold_pct)) + 100 * GREATEST(p.max_discount_amount, 0), 0)
                         END
                  FROM ludy_crm.quote_line l
                  WHERE l.org_id = q.org_id AND l.quote_id = q.id AND l.kind = 'item' AND l.quantity > 0 AND l.unit_price > 0) > 0
            )
          ELSE
            (SELECT CASE
                      WHEN pg_catalog.bool_or(NOT l.optional OR l.discount_percent > s.discount_approval_threshold_pct) THEN
                        COALESCE(pg_catalog.sum(CASE WHEN l.optional THEN GREATEST(l.quantity * l.unit_price * (l.discount_percent - s.discount_approval_threshold_pct), 0)
                                                     ELSE l.quantity * l.unit_price * (l.discount_percent - s.discount_approval_threshold_pct) END), 0)
                        + 100 * CASE
                                  WHEN p.discount_kind = 'fixed' THEN GREATEST(LEAST(p.discount_value, COALESCE(p.max_discount_amount, p.discount_value)), 0)
                                  ELSE GREATEST(COALESCE(q.promo_discount_amount, 0), 0)
                                END
                      ELSE
                        COALESCE(pg_catalog.max(l.quantity * l.unit_price * (l.discount_percent - s.discount_approval_threshold_pct))
                        + 100 * CASE
                                  WHEN p.discount_kind = 'fixed' THEN GREATEST(LEAST(p.discount_value, COALESCE(p.max_discount_amount, p.discount_value)), 0)
                                  ELSE GREATEST(COALESCE(q.promo_discount_amount, 0), 0)
                                END, 0)
                    END
             FROM ludy_crm.quote_line l
             WHERE l.org_id = q.org_id AND l.quote_id = q.id AND l.kind = 'item' AND l.quantity > 0 AND l.unit_price > 0) > 0
        END
      )
    ORDER BY q.discount_requested_at, q.id
    LIMIT ${limit}`.execute(ctx.trx);
  return rows;
}
