// SPDX-License-Identifier: AGPL-3.0-only
// Bounded read-only Finance stock catalog lookup for CRM Quote Editor (#11934, docs/plan/crm-quotes.md sections 2, 4.2, 5, 10).
// Reuses Finance's existing `finance.stock_item.list` query via ctx.query() (zero cross-module SQL) and enriches items with
// selling-side last-sold quote price and currency from CRM-owned tables only. Never exposes cost price, purchase price,
// COGS, margin, stock account, or supplier fields.
import { sql } from 'kysely';
import {
  QUOTE_STOCK_CATALOG_PAGE_SIZE,
  zQuoteStockCatalogQuery,
  type QuoteStockCatalogItem,
  type QuoteStockCatalogResult,
  type StockItem,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export async function isFinanceActive(ctx: Pick<QueryContext, 'installed' | 'appEnabled'>): Promise<boolean> {
  if (!ctx.installed('finance')) return false;
  return ctx.appEnabled('finance');
}

interface LastSoldPriceRow {
  stock_item_id: string;
  unit_price: string;
  currency: string;
}

export const quoteStockCatalog = defineQuery({
  name: 'crm.quote.stock_catalog',
  input: zQuoteStockCatalogQuery,
  access: ALL,
  handler: async (ctx, input): Promise<QuoteStockCatalogResult> => {
    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['base_currency'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const orgBaseCurrency = (tenant?.base_currency ?? 'VND').trim().toUpperCase();

    if (!(await isFinanceActive(ctx))) {
      return {
        financeEnabled: false,
        orgBaseCurrency,
        items: [],
        hasMore: false,
      };
    }

    const limit = input.limit ?? QUOTE_STOCK_CATALOG_PAGE_SIZE;
    const offset = input.offset ?? 0;
    const search = input.search?.trim() || undefined;
    const rawItems = await ctx.query<StockItem[]>('finance.stock_item.list', {
      includeInactive: false,
      ...(search ? { search } : {}),
      limit: limit + 1,
      offset,
    });

    const hasMore = rawItems.length > limit;
    const pageItems = hasMore ? rawItems.slice(0, limit) : rawItems;
    const itemIds = pageItems.map((item) => item.id);

    const lastSoldByItem = new Map<string, { price: string; currency: string }>();
    if (itemIds.length > 0) {
      const partyId = input.partyId ?? null;
      const targetCurrency = input.currency?.trim().toUpperCase() ?? null;
      const { rows } = await sql<LastSoldPriceRow>`
        SELECT DISTINCT ON (l.stock_item_id)
          l.stock_item_id::text AS stock_item_id,
          l.unit_price::text AS unit_price,
          q.currency
        FROM ludy_crm.quote_line l
        JOIN ludy_crm.quote q ON q.org_id = l.org_id AND q.id = l.quote_id
        WHERE l.org_id = ${ctx.orgId}::uuid
          AND l.kind = 'item'
          AND l.stock_item_id = ANY (${itemIds}::uuid[])
          AND l.unit_price > 0
          AND q.status <> 'declined'
        ORDER BY
          l.stock_item_id,
          (CASE WHEN ${targetCurrency}::text IS NOT NULL AND q.currency = ${targetCurrency}::text THEN 0 ELSE 1 END) ASC,
          (CASE WHEN ${partyId}::uuid IS NOT NULL AND q.party_id = ${partyId}::uuid THEN 0 ELSE 1 END) ASC,
          q.created_at DESC,
          l.line_no ASC`.execute(ctx.trx);
      for (const row of rows) {
        const normalizedCurrency = row.currency.trim().toUpperCase();
        lastSoldByItem.set(row.stock_item_id, {
          price: money(row.unit_price).toFixed(),
          currency: normalizedCurrency,
        });
      }
    }

    const items: QuoteStockCatalogItem[] = pageItems.map((item) => {
      const lastSold = lastSoldByItem.get(item.id) ?? null;
      const unit = item.unit.trim();
      return {
        id: item.id,
        sku: item.code,
        name: item.name,
        unit: unit === '' ? null : unit,
        onHand: money(item.onHand).toFixed(),
        lastSoldPrice: lastSold?.price ?? null,
        currency: lastSold?.currency ?? null,
        provisional: true,
      };
    });

    return {
      financeEnabled: true,
      orgBaseCurrency,
      items,
      hasMore,
    };
  },
});

export const quoteStockCatalogQueries = [quoteStockCatalog];
