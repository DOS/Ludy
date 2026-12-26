// SPDX-License-Identifier: AGPL-3.0-only
// Bounded read-only Finance stock catalog lookup for CRM Quote Editor (#11934, docs/plan/crm-quotes.md sections 2, 4.2, 5, 10).
// Reuses Finance's existing `finance.stock_item.list` query via ctx.query() (zero cross-module SQL) and enriches items with
// selling-side last-sold quote price and currency from CRM-owned tables only. Never exposes cost price, purchase price,
// COGS, margin, stock account, or supplier fields.
import { sql } from 'kysely';
import {
  QUOTE_STOCK_CATALOG_MAX_OFFSET,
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
  if (ctx.appEnabled && !(await ctx.appEnabled('finance'))) return false;
  return true;
}

/**
 * Resolves the issuing legal entity ID for a quote (matching `quoteSend`): the quote's own issuer_entity_id,
 * its revised source's issuer_entity_id, or the org's default / oldest legal entity.
 */
export async function resolveQuoteIssuerEntityId(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  quoteId?: string,
): Promise<string | null> {
  if (quoteId) {
    const quoteRow = await ctx.trx
      .selectFrom('ludy_crm.quote')
      .select(['issuer_entity_id', 'revises_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', quoteId)
      .executeTakeFirst();
    if (quoteRow?.issuer_entity_id) return quoteRow.issuer_entity_id;
    if (quoteRow?.revises_id) {
      const source = await ctx.trx
        .selectFrom('ludy_crm.quote')
        .select(['issuer_entity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', quoteRow.revises_id)
        .executeTakeFirst();
      if (source?.issuer_entity_id) return source.issuer_entity_id;
    }
  }
  const entity =
    (await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('is_default', '=', true)
      .executeTakeFirst()) ??
    (await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .orderBy('created_at')
      .orderBy('id')
      .executeTakeFirst());
  return entity?.id ?? null;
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
    const legalEntityId = await resolveQuoteIssuerEntityId(ctx, input.quoteId);
    const lookup = await ctx.query<StockItem[]>('finance.stock_item.list', {
      includeInactive: false,
      ...(legalEntityId ? { legalEntityId } : {}),
      ...(search ? { search } : {}),
      limit: limit + 1,
      offset,
    });
    if (lookup.status !== 'ok') {
      return {
        financeEnabled: false,
        orgBaseCurrency,
        items: [],
        hasMore: false,
      };
    }

    const rawItems = lookup.value;
    const hasMore = rawItems.length > limit && offset + limit <= QUOTE_STOCK_CATALOG_MAX_OFFSET;
    const pageItems = rawItems.length > limit ? rawItems.slice(0, limit) : rawItems;
    const itemIds = pageItems.map((item) => item.id);

    const lastSoldByItem = new Map<string, { price: string; currency: string }>();
    if (pageItems.length > 0) {
      const partyId = input.partyId ?? null;
      const currentQuoteId = input.quoteId ?? null;
      const targetCurrency = input.currency?.trim().toUpperCase() ?? null;
      const itemUnits = pageItems.map((item) => item.unit.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim());
      const { rows } = await sql<LastSoldPriceRow>`
        WITH target_items AS (
          SELECT *
          FROM ROWS FROM (
            pg_catalog.unnest(${itemIds}::uuid[]),
            pg_catalog.unnest(${itemUnits}::text[])
          ) AS t(item_id, normalized_unit)
        )
        SELECT DISTINCT ON (l.stock_item_id)
          l.stock_item_id::text AS stock_item_id,
          l.unit_price::text AS unit_price,
          q.currency
        FROM target_items ti
        JOIN ludy_crm.quote_line l ON l.org_id = ${ctx.orgId}::uuid AND l.stock_item_id = ti.item_id
        JOIN ludy_crm.quote q ON q.org_id = l.org_id AND q.id = l.quote_id
        WHERE l.kind = 'item'
          AND l.unit_price > 0
          AND q.status IN ('accepted', 'sent')
          AND (${currentQuoteId}::uuid IS NULL OR q.id <> ${currentQuoteId}::uuid)
          AND (
            l.unit IS NULL
            OR pg_catalog.btrim(l.unit) = ''
            OR pg_catalog.lower(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.normalize(l.unit, 'NFC'), '[[:space:]]+', ' ', 'g'))) = ti.normalized_unit
          )
          AND (
            (q.status = 'accepted' AND q.accepted_line_nos IS NOT NULL AND l.line_no = ANY (q.accepted_line_nos))
            OR ((q.status <> 'accepted' OR q.accepted_line_nos IS NULL) AND l.selected)
          )
        ORDER BY
          l.stock_item_id,
          (CASE WHEN ${targetCurrency}::text IS NOT NULL AND q.currency = ${targetCurrency}::text THEN 0 ELSE 1 END) ASC,
          (CASE WHEN ${partyId}::uuid IS NOT NULL AND q.party_id = ${partyId}::uuid THEN 0 ELSE 1 END) ASC,
          (CASE WHEN q.status = 'accepted' THEN 0 ELSE 1 END) ASC,
          q.created_at DESC,
          q.id DESC,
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
