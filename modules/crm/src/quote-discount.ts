// SPDX-License-Identifier: AGPL-3.0-only
// The optional discount threshold of an org's quotes (#11936, docs/plan/crm-quotes.md question O2): with none set (the default) nothing here applies. With one, a member's send of a quote
// whose discount is above it needs an owner's or an admin's approval of the draft as it stands. An approval names the draft's version, which every save raises, so an edit asks again.
// Deterministic: decimal strings through @ludy/l10n-vn, no model. The database holds the same rule on the send (ludy_crm.quote_discount_guard).
import type { MemberRole } from '@ludy/db';
import type { QuoteDiscountApproval } from '@ludy/kernel-contract';
import type { QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { sql } from 'kysely';

export interface DiscountLine {
  quantity: string;
  unitPrice: string;
  discountPercent: string;
  optional: boolean;
}

// The discount percent of the quote when it is above the threshold, else null. A quote carries discounts on its lines only, so its discount is what the lines take off together, before VAT:
// sum(price x percent) / sum(price). The customer may take or leave each optional line (one switched off by default too), so this is the highest discount any choice of them gives: the mandatory
// lines, then the optional ones from the most discounted down for as long as each raises the total. The comparisons are exact (no division); the percent answered is rounded up to two decimals,
// so it never reads as equal to a threshold it is above.
export function discountAbove(lines: readonly DiscountLine[], threshold: string): string | null {
  let gross = money(0);
  let off = money(0);
  const add = (line: DiscountLine) => {
    const price = money(line.quantity).times(line.unitPrice);
    gross = gross.plus(price);
    off = off.plus(price.times(line.discountPercent));
  };
  for (const line of lines) if (!line.optional) add(line);
  const optional = lines.filter((l) => l.optional).sort((a, b) => money(b.discountPercent).comparedTo(a.discountPercent));
  for (const line of optional) {
    if (!gross.isZero() && !gross.times(line.discountPercent).greaterThan(off)) break;
    add(line);
  }
  if (!off.greaterThan(gross.times(threshold))) return null;
  // 0 is ROUND_UP in decimal.js.
  return off.dividedBy(gross).toDecimalPlaces(2, 0).toFixed();
}

// Where a quote stands against the org's threshold: null when it is not a draft, no threshold is set or its discount is not above it.
export async function quoteDiscountApproval(ctx: Pick<QueryContext, 'trx' | 'orgId'>, quoteId: string): Promise<QuoteDiscountApproval | null> {
  const row = await ctx.trx
    .selectFrom('ludy_crm.quote as q')
    .innerJoin('ludy_crm.quote_setting as s', 's.org_id', 'q.org_id')
    .select(['q.version', 'q.discount_requested_version', 'q.discount_approved_version', 's.discount_approval_threshold_pct as threshold'])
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
      AND (SELECT SUM(CASE WHEN l.optional THEN GREATEST(l.quantity * l.unit_price * (l.discount_percent - s.discount_approval_threshold_pct), 0)
                           ELSE l.quantity * l.unit_price * (l.discount_percent - s.discount_approval_threshold_pct) END)
           FROM ludy_crm.quote_line l WHERE l.org_id = q.org_id AND l.quote_id = q.id AND l.kind = 'item') > 0
      AND s.discount_approval_threshold_pct IS NOT NULL
    ORDER BY q.discount_requested_at, q.id
    LIMIT ${limit}`.execute(ctx.trx);
  return rows;
}
