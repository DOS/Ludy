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
  unit?: string | undefined;
  /** True only when Finance verified that this item's normalized name is unique across ALL active org items. */
  nameUnique?: boolean | undefined;
}

export interface LastSoldPrice {
  unitPrice: string;
  currency: string;
}

const normalizeKey = (value: string): string => value.trim().toLowerCase();

/**
 * Returns normalized item names that uniquely identify a single item in the requested batch.
 * Prevents cross-item price leakage when two distinct SKUs share the same name with different specs or units.
 */
function uniqueNameKeys(items: readonly ItemPriceRef[]): Set<string> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const key = normalizeKey(item.name);
    if (key !== '') counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const unique = new Set<string>();
  for (const [key, count] of counts) {
    if (count === 1) unique.add(key);
  }
  return unique;
}

interface OrderPriceRow {
  norm_unit: string | null;
  unit_price: string;
  currency: string;
  order_date: string;
  confirmed_at_key: string;
  order_id: string;
  line_no: number;
}

interface QuotePriceRow {
  norm_unit: string | null;
  unit_price: string;
  currency: string;
  status_rank: number;
  sort_at_key: string;
  quote_id: string;
  line_no: number;
}

/**
 * Picks the most recent eligible confirmed sales-order line between an exact-unit match and an untyped-unit match
 * (matching the SQL ORDER BY precedence; breaks exact ties in favor of `exactUnit`).
 */
function pickLatestOrderRow<T extends OrderPriceRow>(exactUnit: T | undefined, untypedUnit: T | undefined): T | undefined {
  if (!exactUnit) return untypedUnit;
  if (!untypedUnit) return exactUnit;
  if (exactUnit.order_date !== untypedUnit.order_date) return exactUnit.order_date > untypedUnit.order_date ? exactUnit : untypedUnit;
  if (exactUnit.confirmed_at_key !== untypedUnit.confirmed_at_key) return exactUnit.confirmed_at_key > untypedUnit.confirmed_at_key ? exactUnit : untypedUnit;
  if (exactUnit.order_id !== untypedUnit.order_id) return exactUnit.order_id > untypedUnit.order_id ? exactUnit : untypedUnit;
  if (exactUnit.line_no !== untypedUnit.line_no) return exactUnit.line_no > untypedUnit.line_no ? exactUnit : untypedUnit;
  return exactUnit;
}

/**
 * Picks the highest-precedence / most recent eligible quote line between an exact-unit match and an untyped-unit match
 * (accepted beats sent, then newest timestamp, quote id, line_no; breaks exact ties in favor of `exactUnit`).
 */
function pickLatestQuoteRow<T extends QuotePriceRow>(exactUnit: T | undefined, untypedUnit: T | undefined): T | undefined {
  if (!exactUnit) return untypedUnit;
  if (!untypedUnit) return exactUnit;
  if (exactUnit.status_rank !== untypedUnit.status_rank) return exactUnit.status_rank < untypedUnit.status_rank ? exactUnit : untypedUnit;
  if (exactUnit.sort_at_key !== untypedUnit.sort_at_key) return exactUnit.sort_at_key > untypedUnit.sort_at_key ? exactUnit : untypedUnit;
  if (exactUnit.quote_id !== untypedUnit.quote_id) return exactUnit.quote_id > untypedUnit.quote_id ? exactUnit : untypedUnit;
  if (exactUnit.line_no !== untypedUnit.line_no) return exactUnit.line_no > untypedUnit.line_no ? exactUnit : untypedUnit;
  return exactUnit;
}

/**
 * Resolves the latest customer-facing unit price and currency per stock item from CRM records using bounded
 * `DISTINCT ON` SQL queries (at most 1 row returned per item+unit per stage; zero N+1).
 * Precedence per item:
 *   1. Latest confirmed sales order line matched by `stock_item_id`
 *   2. Latest confirmed sales order line with `stock_item_id IS NULL` matched by unique trimmed case-insensitive `description` (and unit when present)
 *   3. Latest accepted or sent quote line (`selected = true`) matched by `stock_item_id`
 *   4. Latest accepted or sent quote line (`selected = true`, `stock_item_id IS NULL`) matched by unique trimmed case-insensitive `description` (and unit when present)
 */
export async function loadLastSoldPrices(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  items: readonly ItemPriceRef[],
): Promise<Map<string, LastSoldPrice>> {
  const out = new Map<string, LastSoldPrice>();
  if (items.length === 0) return out;

  const uniqueNames = uniqueNameKeys(items);
  // Fail closed on free-text description fallback unless Finance confirmed catalog-wide active-name uniqueness
  // (`nameUnique === true`) AND the name is unique within the current batch.
  const canFallbackByName = (item: ItemPriceRef): boolean =>
    item.nameUnique === true && uniqueNames.has(normalizeKey(item.name));
  const itemIds = [...new Set(items.map((i) => i.id))];

  // 1. Confirmed sales order lines linked by stock_item_id (latest 1 row per stock_item_id + normalized unit,
  // accepting only matching unit or untyped unit so a carton/box line never supplies a single-unit price).
  const { rows: orderIdRows } = await sql<OrderPriceRow & { stock_item_id: string }>`
    SELECT DISTINCT ON (l.stock_item_id, pg_catalog.lower(pg_catalog.btrim(COALESCE(l.unit, ''))))
           l.stock_item_id::text AS stock_item_id,
           CASE WHEN l.unit IS NULL OR pg_catalog.btrim(l.unit) = '' THEN NULL ELSE pg_catalog.lower(pg_catalog.btrim(l.unit)) END AS norm_unit,
           l.unit_price::text AS unit_price,
           o.currency AS currency,
           o.order_date::text AS order_date,
           COALESCE(to_char(o.confirmed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), '') AS confirmed_at_key,
           o.id::text AS order_id,
           l.line_no AS line_no
    FROM ludy_crm.sales_order_line l
    INNER JOIN ludy_crm.sales_order o
      ON o.org_id = l.org_id
     AND o.id = l.order_id
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND o.status = 'confirmed'
      AND o.total > 0
      AND l.kind = 'item'
      AND l.unit_price IS NOT NULL
      AND l.stock_item_id = ANY(${itemIds}::uuid[])
    ORDER BY l.stock_item_id,
             pg_catalog.lower(pg_catalog.btrim(COALESCE(l.unit, ''))),
             o.order_date DESC,
             o.confirmed_at DESC NULLS LAST,
             o.id DESC,
             l.line_no DESC
  `.execute(ctx.trx);

  for (const item of items) {
    const unitKey = item.unit ? normalizeKey(item.unit) : null;
    const exactUnit = unitKey ? orderIdRows.find((r) => r.stock_item_id === item.id && r.norm_unit === unitKey) : undefined;
    const untypedUnit = orderIdRows.find((r) => r.stock_item_id === item.id && r.norm_unit === null);
    const matched = pickLatestOrderRow(exactUnit, untypedUnit);
    if (matched) {
      out.set(item.id, { unitPrice: money(matched.unit_price).toFixed(), currency: matched.currency });
    }
  }

  // 2. Confirmed sales order free-text lines (`stock_item_id IS NULL`) for still-unmatched items with catalog-unique names.
  const orderMissingByName = items.filter((i) => !out.has(i.id) && canFallbackByName(i));
  if (orderMissingByName.length > 0) {
    const names = [...new Set(orderMissingByName.map((i) => normalizeKey(i.name)))];
    const { rows: orderNameRows } = await sql<OrderPriceRow & { norm_desc: string }>`
      SELECT DISTINCT ON (pg_catalog.lower(pg_catalog.btrim(l.description)), pg_catalog.lower(pg_catalog.btrim(COALESCE(l.unit, ''))))
             pg_catalog.lower(pg_catalog.btrim(l.description)) AS norm_desc,
             CASE WHEN l.unit IS NULL OR pg_catalog.btrim(l.unit) = '' THEN NULL ELSE pg_catalog.lower(pg_catalog.btrim(l.unit)) END AS norm_unit,
             l.unit_price::text AS unit_price,
             o.currency AS currency,
             o.order_date::text AS order_date,
             COALESCE(to_char(o.confirmed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), '') AS confirmed_at_key,
             o.id::text AS order_id,
             l.line_no AS line_no
      FROM ludy_crm.sales_order_line l
      INNER JOIN ludy_crm.sales_order o
        ON o.org_id = l.org_id
       AND o.id = l.order_id
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND o.status = 'confirmed'
        AND o.total > 0
        AND l.kind = 'item'
        AND l.stock_item_id IS NULL
        AND l.unit_price IS NOT NULL
        AND pg_catalog.lower(pg_catalog.btrim(l.description)) = ANY(${names}::text[])
      ORDER BY pg_catalog.lower(pg_catalog.btrim(l.description)),
               pg_catalog.lower(pg_catalog.btrim(COALESCE(l.unit, ''))),
               o.order_date DESC,
               o.confirmed_at DESC NULLS LAST,
               o.id DESC,
               l.line_no DESC
    `.execute(ctx.trx);

    for (const item of orderMissingByName) {
      const nameKey = normalizeKey(item.name);
      const unitKey = item.unit ? normalizeKey(item.unit) : null;
      const exactUnit = unitKey ? orderNameRows.find((r) => r.norm_desc === nameKey && r.norm_unit === unitKey) : undefined;
      const untypedUnit = orderNameRows.find((r) => r.norm_desc === nameKey && r.norm_unit === null);
      const matched = pickLatestOrderRow(exactUnit, untypedUnit);
      if (matched) {
        out.set(item.id, { unitPrice: money(matched.unit_price).toFixed(), currency: matched.currency });
      }
    }
  }

  const missingAfterOrders = items.filter((i) => !out.has(i.id));
  if (missingAfterOrders.length === 0) return out;

  // 3. Accepted/sent quote lines linked by stock_item_id (latest 1 row per stock_item_id + normalized unit).
  const missingIds = [...new Set(missingAfterOrders.map((i) => i.id))];
  const { rows: quoteIdRows } = await sql<QuotePriceRow & { stock_item_id: string }>`
    SELECT DISTINCT ON (l.stock_item_id, pg_catalog.lower(pg_catalog.btrim(COALESCE(l.unit, ''))))
           l.stock_item_id::text AS stock_item_id,
           CASE WHEN l.unit IS NULL OR pg_catalog.btrim(l.unit) = '' THEN NULL ELSE pg_catalog.lower(pg_catalog.btrim(l.unit)) END AS norm_unit,
           l.unit_price::text AS unit_price,
           q.currency AS currency,
           (CASE WHEN q.status = 'accepted' THEN 0 ELSE 1 END) AS status_rank,
           COALESCE(to_char(COALESCE(q.decided_at, q.sent_at, q.created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), '') AS sort_at_key,
           q.id::text AS quote_id,
           l.line_no AS line_no
    FROM ludy_crm.quote_line l
    INNER JOIN ludy_crm.quote q
      ON q.org_id = l.org_id
     AND q.id = l.quote_id
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND q.status IN ('accepted', 'sent')
      AND l.kind = 'item'
      AND (CASE WHEN q.status = 'accepted' AND q.accepted_line_nos IS NOT NULL THEN l.line_no = ANY(q.accepted_line_nos) ELSE l.selected = true END)
      AND l.unit_price IS NOT NULL
      AND l.stock_item_id = ANY(${missingIds}::uuid[])
    ORDER BY l.stock_item_id,
             pg_catalog.lower(pg_catalog.btrim(COALESCE(l.unit, ''))),
             (CASE WHEN q.status = 'accepted' THEN 0 ELSE 1 END) ASC,
             COALESCE(q.decided_at, q.sent_at, q.created_at) DESC NULLS LAST,
             q.id DESC,
             l.line_no DESC
  `.execute(ctx.trx);

  for (const item of missingAfterOrders) {
    const unitKey = item.unit ? normalizeKey(item.unit) : null;
    const exactUnit = unitKey ? quoteIdRows.find((r) => r.stock_item_id === item.id && r.norm_unit === unitKey) : undefined;
    const untypedUnit = quoteIdRows.find((r) => r.stock_item_id === item.id && r.norm_unit === null);
    const matched = pickLatestQuoteRow(exactUnit, untypedUnit);
    if (matched) {
      out.set(item.id, { unitPrice: money(matched.unit_price).toFixed(), currency: matched.currency });
    }
  }

  // 4. Accepted/sent quote free-text lines (`stock_item_id IS NULL`) for still-unmatched items with catalog-unique names.
  const quoteMissingByName = missingAfterOrders.filter((i) => !out.has(i.id) && canFallbackByName(i));
  if (quoteMissingByName.length > 0) {
    const names = [...new Set(quoteMissingByName.map((i) => normalizeKey(i.name)))];
    const { rows: quoteNameRows } = await sql<QuotePriceRow & { norm_desc: string }>`
      SELECT DISTINCT ON (pg_catalog.lower(pg_catalog.btrim(l.description)), pg_catalog.lower(pg_catalog.btrim(COALESCE(l.unit, ''))))
             pg_catalog.lower(pg_catalog.btrim(l.description)) AS norm_desc,
             CASE WHEN l.unit IS NULL OR pg_catalog.btrim(l.unit) = '' THEN NULL ELSE pg_catalog.lower(pg_catalog.btrim(l.unit)) END AS norm_unit,
             l.unit_price::text AS unit_price,
             q.currency AS currency,
             (CASE WHEN q.status = 'accepted' THEN 0 ELSE 1 END) AS status_rank,
             COALESCE(to_char(COALESCE(q.decided_at, q.sent_at, q.created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), '') AS sort_at_key,
             q.id::text AS quote_id,
             l.line_no AS line_no
      FROM ludy_crm.quote_line l
      INNER JOIN ludy_crm.quote q
        ON q.org_id = l.org_id
       AND q.id = l.quote_id
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND q.status IN ('accepted', 'sent')
        AND l.kind = 'item'
        AND (CASE WHEN q.status = 'accepted' AND q.accepted_line_nos IS NOT NULL THEN l.line_no = ANY(q.accepted_line_nos) ELSE l.selected = true END)
        AND l.stock_item_id IS NULL
        AND l.unit_price IS NOT NULL
        AND pg_catalog.lower(pg_catalog.btrim(l.description)) = ANY(${names}::text[])
      ORDER BY pg_catalog.lower(pg_catalog.btrim(l.description)),
               pg_catalog.lower(pg_catalog.btrim(COALESCE(l.unit, ''))),
               (CASE WHEN q.status = 'accepted' THEN 0 ELSE 1 END) ASC,
               COALESCE(q.decided_at, q.sent_at, q.created_at) DESC NULLS LAST,
               q.id DESC,
               l.line_no DESC
    `.execute(ctx.trx);

    for (const item of quoteMissingByName) {
      const nameKey = normalizeKey(item.name);
      const unitKey = item.unit ? normalizeKey(item.unit) : null;
      const exactUnit = unitKey ? quoteNameRows.find((r) => r.norm_desc === nameKey && r.norm_unit === unitKey) : undefined;
      const untypedUnit = quoteNameRows.find((r) => r.norm_desc === nameKey && r.norm_unit === null);
      const matched = pickLatestQuoteRow(exactUnit, untypedUnit);
      if (matched) {
        out.set(item.id, { unitPrice: money(matched.unit_price).toFixed(), currency: matched.currency });
      }
    }
  }

  return out;
}

export const zCrmItemsLastSoldPricesInput = z.strictObject({
  items: z
    .array(
      z.strictObject({
        id: zId,
        name: z.string().max(300),
        unit: z.string().max(40).optional(),
        nameUnique: z.boolean().optional(),
      }),
    )
    .max(CRM_ITEM_PRICES_BATCH_MAX),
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
