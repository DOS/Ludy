// SPDX-License-Identifier: AGPL-3.0-only
// Batched last-sold unit price lookup from CRM sales orders and quotes (#6821, ADR-0050 A3):
// shared by `crm.mcp.items_list` (MCP tool `ludy_items_list`) and the deterministic reply approval card check
// (`crm.items.last_sold_prices`) so Dy and the human approval card always read the exact same price source.
//
// Zero cross-module SQL: reads ONLY `ludy_crm.sales_order`, `ludy_crm.sales_order_line`, `ludy_crm.quote`,
// and `ludy_crm.quote_line` under caller RLS (`org_id = ctx.orgId`). Money values are always returned as
// canonical decimal strings via `money(...).toFixed()`, never JS numbers.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { zId } from '@ludy/kernel-contract';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';

const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];
export const CRM_ITEM_PRICES_BATCH_MAX = 200;

export interface ItemPriceRef {
  id: string;
  name: string;
}

export interface LastSoldPrice {
  unitPrice: string;
  currency: string;
}

const normalizeNameKey = (name: string): string => name.trim().toLowerCase();

/**
 * Resolves the latest customer-facing unit price and currency per stock item from CRM records in 2 bounded queries (zero N+1).
 * Precedence per item:
 *   1. Latest confirmed sales order line matched by `stock_item_id`
 *   2. Latest confirmed sales order line matched by exact trimmed case-insensitive `description = item.name`
 *   3. Latest accepted or sent quote line (selected = true) matched by `stock_item_id`
 *   4. Latest accepted or sent quote line (selected = true) matched by exact trimmed case-insensitive `description = item.name`
 */
export async function loadLastSoldPrices(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  items: readonly ItemPriceRef[],
): Promise<Map<string, LastSoldPrice>> {
  const out = new Map<string, LastSoldPrice>();
  if (items.length === 0) return out;

  const itemIds = [...new Set(items.map((i) => i.id))];
  const lowerNames = [...new Set(items.map((i) => normalizeNameKey(i.name)).filter((n) => n !== ''))];

  const orderById = new Map<string, LastSoldPrice>();
  const orderByName = new Map<string, LastSoldPrice>();

  const { rows: orderRows } = await sql<{
    stock_item_id: string | null;
    norm_desc: string;
    unit_price: string;
    currency: string;
  }>`
    SELECT l.stock_item_id::text AS stock_item_id,
           pg_catalog.lower(pg_catalog.btrim(l.description)) AS norm_desc,
           l.unit_price::text AS unit_price,
           o.currency AS currency
    FROM ludy_crm.sales_order_line l
    INNER JOIN ludy_crm.sales_order o
      ON o.org_id = l.org_id
     AND o.id = l.order_id
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND o.status = 'confirmed'
      AND l.kind = 'item'
      AND l.unit_price IS NOT NULL
      AND (
        l.stock_item_id = ANY(${itemIds}::uuid[])
        OR pg_catalog.lower(pg_catalog.btrim(l.description)) = ANY(${lowerNames}::text[])
      )
    ORDER BY o.order_date DESC, o.confirmed_at DESC, o.id DESC, l.line_no DESC
  `.execute(ctx.trx);

  for (const r of orderRows) {
    const price: LastSoldPrice = { unitPrice: money(r.unit_price).toFixed(), currency: r.currency };
    if (r.stock_item_id && !orderById.has(r.stock_item_id)) {
      orderById.set(r.stock_item_id, price);
    }
    if (r.norm_desc && !orderByName.has(r.norm_desc)) {
      orderByName.set(r.norm_desc, price);
    }
  }

  for (const item of items) {
    const matched = orderById.get(item.id) ?? orderByName.get(normalizeNameKey(item.name));
    if (matched) out.set(item.id, matched);
  }

  const missing = items.filter((i) => !out.has(i.id));
  if (missing.length === 0) return out;

  const missingIds = [...new Set(missing.map((i) => i.id))];
  const missingNames = [...new Set(missing.map((i) => normalizeNameKey(i.name)).filter((n) => n !== ''))];

  const quoteById = new Map<string, LastSoldPrice>();
  const quoteByName = new Map<string, LastSoldPrice>();

  const { rows: quoteRows } = await sql<{
    stock_item_id: string | null;
    norm_desc: string;
    unit_price: string;
    currency: string;
  }>`
    SELECT l.stock_item_id::text AS stock_item_id,
           pg_catalog.lower(pg_catalog.btrim(l.description)) AS norm_desc,
           l.unit_price::text AS unit_price,
           q.currency AS currency
    FROM ludy_crm.quote_line l
    INNER JOIN ludy_crm.quote q
      ON q.org_id = l.org_id
     AND q.id = l.quote_id
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND q.status IN ('accepted', 'sent')
      AND l.kind = 'item'
      AND l.selected = true
      AND l.unit_price IS NOT NULL
      AND (
        l.stock_item_id = ANY(${missingIds}::uuid[])
        OR pg_catalog.lower(pg_catalog.btrim(l.description)) = ANY(${missingNames}::text[])
      )
    ORDER BY (CASE WHEN q.status = 'accepted' THEN 0 ELSE 1 END) ASC,
             pg_catalog.coalesce(q.decided_at, q.sent_at, q.created_at) DESC,
             q.id DESC,
             l.line_no DESC
  `.execute(ctx.trx);

  for (const r of quoteRows) {
    const price: LastSoldPrice = { unitPrice: money(r.unit_price).toFixed(), currency: r.currency };
    if (r.stock_item_id && !quoteById.has(r.stock_item_id)) {
      quoteById.set(r.stock_item_id, price);
    }
    if (r.norm_desc && !quoteByName.has(r.norm_desc)) {
      quoteByName.set(r.norm_desc, price);
    }
  }

  for (const item of missing) {
    const matched = quoteById.get(item.id) ?? quoteByName.get(normalizeNameKey(item.name));
    if (matched) out.set(item.id, matched);
  }

  return out;
}

export const zCrmItemsLastSoldPricesInput = z.strictObject({
  items: z.array(z.strictObject({ id: zId, name: z.string().max(300) })).max(CRM_ITEM_PRICES_BATCH_MAX),
});

/**
 * Internal non-MCP query for kernel Inbox reply approval cards (`engage-view.ts`) and approval-time enforcement
 * (`engage-proposals.ts`), called as the approving owner/admin via `ctx.query`.
 */
export const crmItemsLastSoldPrices = defineQuery({
  name: 'crm.items.last_sold_prices',
  input: zCrmItemsLastSoldPricesInput,
  access: GRANTORS,
  handler: async (ctx, input): Promise<Record<string, LastSoldPrice>> => {
    const prices = await loadLastSoldPrices(ctx, input.items);
    return Object.fromEntries(prices.entries());
  },
});
