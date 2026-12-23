// SPDX-License-Identifier: AGPL-3.0-only
// Narrow read-only Finance stock read port (`finance.mcp.stock_items`, #6821, ADR-0050 A3, ADR-0051):
// backs CRM `ludy_items_list` (`crm.mcp.items_list`) so Dy can read active items and provisional on-hand stock
// without cross-module SQL or ever exposing cost price, purchase price, COGS, profit margin, accounts, or move history.
//
// Access & privacy:
// - Strictly company grants of owner/admin holding `ludy.engage.write` (`requireMcpGrant(ctx, { companyOnly: true, scope: 'ludy.engage.write' })`).
//   Refuses read-only grants (`ludy.read` without `ludy.engage.write`), member-bound grants, member/viewer roles, and browser sessions.
// - Projects ONLY `{ id, sku, name, unit, onHand, tainted: true }`, with `onHand` as a decimal string (`plainQuantity`) and every
//   org-typed text field scrubbed through `plainLine`. RLS (`apply_tenant_rls` + `le_scope`) enforces org and legal-entity scope.
import { sql } from 'kysely';
import { z } from 'zod';
import { plainLine, zId } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { defineQuery, requireMcpGrant } from '@ludy/kernel-runtime';
import { plainQuantity } from './domain/stock.ts';

const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];
export const MCP_FINANCE_STOCK_ITEMS_DEFAULT = 25;
export const MCP_FINANCE_STOCK_ITEMS_MAX = 50;

export const zMcpFinanceStockItemsInput = z.strictObject({
  q: z.string().trim().max(100).optional().describe('Optional case-insensitive filter matching item SKU (code) or name.'),
  itemIds: z.array(zId).min(1).max(MCP_FINANCE_STOCK_ITEMS_MAX).optional().describe('Optional explicit active item IDs to fetch.'),
  limit: z.number().int().min(1).max(MCP_FINANCE_STOCK_ITEMS_MAX).default(MCP_FINANCE_STOCK_ITEMS_DEFAULT).describe(`How many active items to return (1 to ${MCP_FINANCE_STOCK_ITEMS_MAX}, default ${MCP_FINANCE_STOCK_ITEMS_DEFAULT}).`),
  cursor: z.strictObject({ sku: z.string().min(1).max(80), id: zId }).optional().describe('The `next` cursor from the previous page.'),
});

export interface McpFinanceStockItem {
  id: string;
  sku: string;
  name: string;
  unit: string;
  onHand: string;
  nameUnique: boolean;
  tainted: true;
}

export interface McpFinanceStockItems {
  items: McpFinanceStockItem[];
  asOf: string;
  next: { sku: string; id: string } | null;
  tainted: true;
}

export const mcpFinanceStockItems = defineQuery({
  name: 'finance.mcp.stock_items',
  input: zMcpFinanceStockItemsInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpFinanceStockItems> => {
    requireMcpGrant(ctx, { companyOnly: true, scope: 'ludy.engage.write' });
    const asOf = new Date().toISOString();

    const moveAgg = ctx.trx
      .selectFrom('ludy_finance.stock_move as m')
      .select(['m.org_id', 'm.item_id'])
      .select(sql<string>`coalesce(pg_catalog.sum(m.quantity), 0)::text`.as('on_hand'))
      .where('m.org_id', '=', ctx.orgId)
      .$if(Boolean(input.itemIds?.length), (qb) => qb.where('m.item_id', 'in', input.itemIds as string[]))
      .groupBy(['m.org_id', 'm.item_id'])
      .as('agg');

    let query = ctx.trx
      .selectFrom('ludy_finance.stock_item as i')
      .leftJoin(moveAgg, (join) => join.onRef('agg.org_id', '=', 'i.org_id').onRef('agg.item_id', '=', 'i.id'))
      .select(['i.id', 'i.code', 'i.name', 'i.unit', 'agg.on_hand'])
      .where('i.org_id', '=', ctx.orgId)
      .where('i.active', '=', true);

    if (input.itemIds && input.itemIds.length > 0) {
      query = query.where('i.id', 'in', input.itemIds);
    }

    const rawSearch = input.q?.trim() ?? '';
    if (rawSearch !== '') {
      const pattern = `%${rawSearch.replace(/[\\%_]/g, '\\$&').toLowerCase()}%`;
      query = query.where(sql<boolean>`(pg_catalog.lower(i.code) LIKE ${pattern} ESCAPE '\\' OR pg_catalog.lower(i.name) LIKE ${pattern} ESCAPE '\\')`);
    }

    if (input.cursor) {
      query = query.where(sql<boolean>`(i.code, i.id) > (${input.cursor.sku}::text, ${input.cursor.id}::uuid)`);
    }

    const rows = await query
      .orderBy('i.code', 'asc')
      .orderBy('i.id', 'asc')
      .limit(input.limit + 1)
      .execute();

    const page = rows.slice(0, input.limit);
    const pageNormNames = [...new Set(page.map((r) => r.name.trim().toLowerCase()).filter(Boolean))];
    const activeNameCounts = new Map<string, number>();
    if (pageNormNames.length > 0) {
      const { rows: countRows } = await sql<{ norm_name: string; cnt: number }>`
        SELECT pg_catalog.lower(pg_catalog.btrim(name)) AS norm_name,
               pg_catalog.count(*)::int AS cnt
        FROM ludy_finance.stock_item
        WHERE org_id = ${ctx.orgId}::uuid
          AND active = true
          AND pg_catalog.lower(pg_catalog.btrim(name)) = ANY(${pageNormNames}::text[])
        GROUP BY pg_catalog.lower(pg_catalog.btrim(name))
      `.execute(ctx.trx);
      for (const cr of countRows) activeNameCounts.set(cr.norm_name, Number(cr.cnt));
    }
    const items: McpFinanceStockItem[] = page.map((r) => ({
      id: r.id,
      sku: plainLine(r.code, 80),
      // Preserve full valid stock-item names (up to 300 chars per zStockItemInput) so `crm.mcp.items_list` can
      // match exact free-text sales-order/quote descriptions before truncating the customer-facing display name to 200.
      name: plainLine(r.name, 300),
      unit: plainLine(r.unit, 40),
      onHand: plainQuantity(r.on_hand ?? '0'),
      nameUnique: activeNameCounts.get(r.name.trim().toLowerCase()) === 1,
      tainted: true,
    }));
    const last = page.at(-1);
    return {
      items,
      asOf,
      next: rows.length > input.limit && last ? { sku: last.code, id: last.id } : null,
      tainted: true,
    };
  },
});
