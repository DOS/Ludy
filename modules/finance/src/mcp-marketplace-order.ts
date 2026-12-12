// SPDX-License-Identifier: AGPL-3.0-only
// Read-only MCP projection of one linked marketplace order (#8186, `ludy_marketplace_order`): returns order status and item lines ONLY from
// `ludy_finance.channel_order` and `ludy_finance.channel_order_line`, for a company grant of an owner or admin holding `ludy.read`.
//
// Privacy boundary: `channel_order` never stores buyer name, phone, email, or shipping address, and this query never joins party or conversation tables.
// Never returned: buyer PII, internal row IDs, legal_entity_id, file hashes/row numbers, or return-handling staff IDs. Every text value is sanitized
// through `plainLine` and marked `tainted: true` so external marketplace item names or SKUs are always treated as data, never instructions.
// All quantities and amounts stay decimal strings from SQL NUMERIC.
import { z } from 'zod';
import { MARKETPLACE_ORDER_NO, plainLine } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import { companyGrantOnly } from './mcp-whole-org.ts';

const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];
export const MCP_MARKETPLACE_ORDER_LINES_MAX = 50;

const PLATFORMS = ['tiktok_shop', 'shopee', 'lazada'] as const;
type MarketplaceOrderPlatform = (typeof PLATFORMS)[number];

const LINE_STAGES = ['placed', 'shipped', 'completed', 'cancelled', 'returned', 'unknown'] as const;
type MarketplaceOrderLineStage = (typeof LINE_STAGES)[number];
type MarketplaceOrderStatus = MarketplaceOrderLineStage | 'partial';

export const zMcpMarketplaceOrderInput = z.strictObject({
  platform: z.enum(PLATFORMS).default('tiktok_shop').describe('Marketplace platform of the order (default tiktok_shop).'),
  orderNo: z
    .string()
    .trim()
    .regex(MARKETPLACE_ORDER_NO, 'Số đơn hàng không hợp lệ')
    .describe('The platform order number linked to an inbox thread (marketplaceOrderNo, 1 to 64 characters).'),
});

interface McpMarketplaceOrderLine {
  lineKey: string;
  sku: string | null;
  itemName: string | null;
  quantity: string;
  unitPrice: string | null;
  amount: string | null;
  stage: MarketplaceOrderLineStage;
  shippedAt: string | null;
  deliveredAt: string | null;
}

interface McpMarketplaceOrder {
  platform: MarketplaceOrderPlatform;
  orderNo: string;
  orderedAt: string | null;
  status: MarketplaceOrderStatus;
  lines: McpMarketplaceOrderLine[];
  lineCount: number;
  truncated: boolean;
  tainted: true;
}

function normalizeStage(raw: string): MarketplaceOrderLineStage {
  return (LINE_STAGES as readonly string[]).includes(raw) ? (raw as MarketplaceOrderLineStage) : 'unknown';
}

function deriveOrderStatus(stages: readonly MarketplaceOrderLineStage[]): MarketplaceOrderStatus {
  if (stages.length === 0) return 'unknown';
  const distinct = new Set(stages);
  if (distinct.size === 1) return stages[0] as MarketplaceOrderLineStage;
  return 'partial';
}

function optionalPlain(value: string | null, max: number): string | null {
  if (value === null) return null;
  const cleaned = plainLine(value, max);
  return cleaned === '' ? null : cleaned;
}

function isoDay(value: string | Date | null): string | null {
  if (value === null) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const text = String(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

export const mcpMarketplaceOrder = defineQuery({
  name: 'finance.mcp.marketplace_order',
  input: zMcpMarketplaceOrderInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpMarketplaceOrder> => {
    companyGrantOnly(ctx);
    const orders = await ctx.trx
      .selectFrom('ludy_finance.channel_order as o')
      .select(['o.id', 'o.platform', 'o.order_no', 'o.ordered_at'])
      .where('o.org_id', '=', ctx.orgId)
      .where('o.platform', '=', input.platform)
      .where('o.order_no', '=', input.orderNo)
      .orderBy('o.created_at', 'desc')
      .orderBy('o.id', 'desc')
      .limit(2)
      .execute();
    if (orders.length === 0) {
      throw new DomainError('MARKETPLACE_ORDER_NOT_FOUND', 404, 'Không tìm thấy đơn hàng sàn thương mại điện tử này');
    }
    if (orders.length > 1) {
      // `channel_order_no_uq` is unique per legal entity: if two visible entities hold the same order number, refuse rather than risk replying with another store's order.
      throw new DomainError('MARKETPLACE_ORDER_AMBIGUOUS', 409, 'Có nhiều pháp nhân cùng có mã đơn hàng này; không xác định được đơn cần đọc');
    }
    const order = orders[0]!;
    const rows = await ctx.trx
      .selectFrom('ludy_finance.channel_order_line as l')
      .select(['l.line_key', 'l.sku', 'l.item_name', 'l.quantity', 'l.unit_price', 'l.amount', 'l.stage', 'l.shipped_at', 'l.delivered_at'])
      .where('l.org_id', '=', ctx.orgId)
      .where('l.order_id', '=', order.id)
      .orderBy('l.line_key', 'asc')
      .orderBy('l.id', 'asc')
      .limit(MCP_MARKETPLACE_ORDER_LINES_MAX)
      .execute();
    const stageCounts = await ctx.trx
      .selectFrom('ludy_finance.channel_order_line as l')
      .select(['l.stage', (eb) => eb.fn.countAll<string>().as('n')])
      .where('l.org_id', '=', ctx.orgId)
      .where('l.order_id', '=', order.id)
      .groupBy('l.stage')
      .execute();
    const lineCount = stageCounts.reduce((sum, entry) => sum + Number(entry.n), 0);
    const lines: McpMarketplaceOrderLine[] = rows.map((row) => ({
      lineKey: plainLine(row.line_key, 120),
      sku: optionalPlain(row.sku, 100),
      itemName: optionalPlain(row.item_name, 200),
      quantity: String(row.quantity),
      unitPrice: row.unit_price === null ? null : String(row.unit_price),
      amount: row.amount === null ? null : String(row.amount),
      stage: normalizeStage(row.stage),
      shippedAt: isoDay(row.shipped_at),
      deliveredAt: isoDay(row.delivered_at),
    }));
    const stages = stageCounts.map((s) => normalizeStage(s.stage));
    return {
      platform: order.platform as MarketplaceOrderPlatform,
      orderNo: plainLine(order.order_no, 64),
      orderedAt: isoDay(order.ordered_at),
      status: deriveOrderStatus(stages),
      lines,
      lineCount,
      truncated: lineCount > lines.length,
      tainted: true,
    };
  },
});
