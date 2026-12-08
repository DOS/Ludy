// SPDX-License-Identifier: AGPL-3.0-only
// Marketplace stock write-back commands and queries (#7360, Build 14e-1, Refs #2525, #2499; plan docs/plan/stock-marketplace-writeback.md).
// Enforces explicit per-connection opt-in, explicit SKU listing mappings, deterministic preview + SHA-256 batchDigest,
// digest-bound R2 external push queueing, and commit-before-send worker transitions (push_begin -> writer -> push_record).
import { sql } from 'kysely';
import { z } from 'zod';
import type { MarketplaceStockPushBatchStatus, MarketplaceStockPushItemStatus, MemberRole } from '@ludy/db';
import { zId } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { normalizeAlias } from './domain/stock.ts';
import type { MarketplacePlatformKey } from './marketplace-provider.ts';
import { computeMarketplaceStockPreview, type StockWritebackPreview } from './marketplace-stock-calc.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

export const MARKETPLACE_STOCK_PUSH_REQUESTED = 'finance.marketplace_stock.push_requested';
export const STOCK_PUSH_IN_FLIGHT_SECONDS = 300;
export const STOCK_PUSH_LIST_LIMIT = 200;
const MAX_LISTINGS_PER_BATCH = 500;

const zDigest = z.string().regex(/^[0-9a-f]{64}$/);
const zTrimmedText = (min: number, max: number) => z.string().trim().min(min).max(max);

const connectionNotFound = () => new DomainError('MARKETPLACE_CONNECTION_NOT_FOUND', 404, 'Không tìm thấy kết nối sàn thương mại điện tử này');

interface LoadedConnection {
  readonly id: string;
  readonly legalEntityId: string;
  readonly channelConnectionId: string;
  readonly provider: string;
  readonly platform: MarketplacePlatformKey;
  readonly status: string;
  readonly stockWritebackEnabled: boolean;
}

async function loadConnection(ctx: Pick<QueryContext, 'trx' | 'orgId'>, connectionId: string, lock = false): Promise<LoadedConnection | null> {
  let query = ctx.trx
    .selectFrom('ludy_finance.marketplace_connection as c')
    .innerJoin('ludy_kernel.channel_connection as ch', (join) => join.onRef('ch.org_id', '=', 'c.org_id').onRef('ch.id', '=', 'c.channel_connection_id'))
    .select(['c.id', 'c.legal_entity_id', 'c.channel_connection_id', 'c.provider', 'c.platform', 'c.stock_writeback_enabled', 'ch.status'])
    .where('c.org_id', '=', ctx.orgId)
    .where('c.id', '=', connectionId);
  if (lock) query = query.forUpdate('c');
  const row = await query.executeTakeFirst();
  if (!row) return null;
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    channelConnectionId: row.channel_connection_id,
    provider: row.provider,
    platform: row.platform,
    status: row.status,
    stockWritebackEnabled: row.stock_writeback_enabled,
  };
}

// Compute current on-hand per (item_id, warehouse_id | null) from ludy_finance.stock_move.
// When warehouseId is null, sum entity-wide; when warehouseId is the entity's default warehouse, fold legacy NULL warehouse moves into it.
async function loadOnHandMap(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  legalEntityId: string,
  pairs: ReadonlyArray<{ readonly itemId: string; readonly warehouseId: string | null }>,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (pairs.length === 0) return out;

  const itemIds = [...new Set(pairs.map((p) => p.itemId))];
  const defaultWh = await ctx.trx
    .selectFrom('ludy_finance.stock_warehouse')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('is_default', '=', true)
    .limit(1)
    .executeTakeFirst();
  const defaultWarehouseId = defaultWh?.id ?? null;

  const { rows: totals } = await sql<{ item_id: string; warehouse_id: string | null; qty: string }>`
    SELECT m.item_id, m.warehouse_id, COALESCE(pg_catalog.sum(m.quantity), 0)::text AS qty
    FROM ludy_finance.stock_move m
    WHERE m.org_id = ${ctx.orgId}::uuid
      AND m.legal_entity_id = ${legalEntityId}::uuid
      AND m.item_id = ANY(${itemIds}::uuid[])
    GROUP BY m.item_id, m.warehouse_id`.execute(ctx.trx);

  const whSum = new Map<string, string>();
  for (const row of totals) {
    if (row.warehouse_id !== null) {
      whSum.set(`${row.item_id}:${row.warehouse_id}`, row.qty);
    }
  }

  // Use SQL decimal sum for entity-wide and default-warehouse folding so no JS float arithmetic is ever used.
  const needEntityWide = pairs.some((p) => p.warehouseId === null);
  const entityWideMap = new Map<string, string>();
  if (needEntityWide) {
    const { rows: entityRows } = await sql<{ item_id: string; qty: string }>`
      SELECT m.item_id, COALESCE(pg_catalog.sum(m.quantity), 0)::text AS qty
      FROM ludy_finance.stock_move m
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.legal_entity_id = ${legalEntityId}::uuid
        AND m.item_id = ANY(${itemIds}::uuid[])
      GROUP BY m.item_id`.execute(ctx.trx);
    for (const r of entityRows) entityWideMap.set(r.item_id, r.qty);
  }

  const defaultFoldMap = new Map<string, string>();
  if (defaultWarehouseId !== null && pairs.some((p) => p.warehouseId === defaultWarehouseId)) {
    const { rows: foldedRows } = await sql<{ item_id: string; qty: string }>`
      SELECT m.item_id, COALESCE(pg_catalog.sum(m.quantity), 0)::text AS qty
      FROM ludy_finance.stock_move m
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.legal_entity_id = ${legalEntityId}::uuid
        AND m.item_id = ANY(${itemIds}::uuid[])
        AND COALESCE(m.warehouse_id, ${defaultWarehouseId}::uuid) = ${defaultWarehouseId}::uuid
      GROUP BY m.item_id`.execute(ctx.trx);
    for (const r of foldedRows) defaultFoldMap.set(r.item_id, r.qty);
  }

  for (const pair of pairs) {
    const key = `${pair.itemId}:${pair.warehouseId ?? 'ALL'}`;
    let raw = '0';
    if (pair.warehouseId === null) {
      raw = entityWideMap.get(pair.itemId) ?? '0';
    } else if (pair.warehouseId === defaultWarehouseId) {
      raw = defaultFoldMap.get(pair.itemId) ?? '0';
    } else {
      raw = whSum.get(`${pair.itemId}:${pair.warehouseId}`) ?? '0';
    }
    out.set(key, money(raw).toFixed(4));
  }
  return out;
}

// Detect whether a connection has staged (unconfirmed) order reports or unconfirmed/unassigned channel_order_line rows.
async function loadUnconfirmedItemIds(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  connection: LoadedConnection,
  listings: ReadonlyArray<{ readonly itemId: string; readonly itemCode: string; readonly platformSkuId: string; readonly sellerSku: string | null }>,
): Promise<{ readonly allBlocked: boolean; readonly blockedItemIds: ReadonlySet<string> }> {
  if (listings.length === 0) return { allBlocked: false, blockedItemIds: new Set() };

  // 1. Any staged marketplace_orders extraction file linked to this connection blocks all listings until confirmed/rejected.
  const { rows: stagedFiles } = await sql<{ one: number }>`
    SELECT 1 AS one
    FROM ludy_finance.marketplace_connection_file f
    JOIN LATERAL (
      SELECT e.status, e.result
      FROM ludy_kernel.extraction e
      WHERE e.org_id = f.org_id AND e.file_id = f.file_id
      ORDER BY e.version DESC
      LIMIT 1
    ) latest ON true
    WHERE f.org_id = ${ctx.orgId}::uuid
      AND f.marketplace_connection_id = ${connection.id}::uuid
      AND latest.status = 'done'
      AND latest.result ->> 'kind' = 'marketplace_orders'
      AND latest.result -> 'summary' ->> 'state' = 'staged'
    LIMIT 1`.execute(ctx.trx);
  if (stagedFiles.length > 0) {
    return { allBlocked: true, blockedItemIds: new Set(listings.map((l) => l.itemId)) };
  }

  // 2. Unconfirmed (`placed` / `unknown`) or unassigned (`shipped` / `completed` without a stock_move) channel_order_line rows.
  const { rows: pendingLines } = await sql<{ sku: string | null }>`
    SELECT DISTINCT l.sku
    FROM ludy_finance.channel_order_line l
    JOIN ludy_finance.channel_order o ON o.org_id = l.org_id AND o.id = l.order_id
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.legal_entity_id = ${connection.legalEntityId}::uuid
      AND o.platform = ${connection.platform}
      AND (
        l.stage IN ('placed', 'unknown')
        OR (
          l.stage IN ('shipped', 'completed')
          AND NOT EXISTS (
            SELECT 1 FROM ludy_finance.stock_move m
            WHERE m.org_id = l.org_id AND m.order_line_id = l.id
          )
        )
      )`.execute(ctx.trx);

  if (pendingLines.length === 0) return { allBlocked: false, blockedItemIds: new Set() };

  const pendingSkuKeys = new Set<string>();
  let hasBlankSku = false;
  for (const row of pendingLines) {
    const key = row.sku ? normalizeAlias(row.sku) : '';
    if (key === '') hasBlankSku = true;
    else pendingSkuKeys.add(key);
  }
  if (hasBlankSku) {
    return { allBlocked: true, blockedItemIds: new Set(listings.map((l) => l.itemId)) };
  }

  const itemIds = [...new Set(listings.map((l) => l.itemId))];
  const aliases = await ctx.trx
    .selectFrom('ludy_finance.stock_alias')
    .select(['item_id', 'alias_key'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', connection.legalEntityId)
    .where('source', '=', connection.platform)
    .where('item_id', 'in', itemIds)
    .execute();
  const aliasesByItem = new Map<string, Set<string>>();
  for (const a of aliases) {
    const set = aliasesByItem.get(a.item_id) ?? new Set<string>();
    set.add(a.alias_key);
    aliasesByItem.set(a.item_id, set);
  }

  const blocked = new Set<string>();
  for (const listing of listings) {
    const candidates = [
      normalizeAlias(listing.itemCode),
      normalizeAlias(listing.platformSkuId),
      listing.sellerSku ? normalizeAlias(listing.sellerSku) : '',
      ...(aliasesByItem.get(listing.itemId) ?? []),
    ].filter((k) => k !== '');
    if (candidates.some((k) => pendingSkuKeys.has(k))) {
      blocked.add(listing.itemId);
    }
  }
  return { allBlocked: false, blockedItemIds: blocked };
}

async function buildLivePreview(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  connection: LoadedConnection,
  providerEnabled: boolean,
  listingIds?: readonly string[],
): Promise<StockWritebackPreview> {
  let query = ctx.trx
    .selectFrom('ludy_finance.marketplace_stock_listing as l')
    .innerJoin('ludy_finance.stock_item as i', (join) => join.onRef('i.org_id', '=', 'l.org_id').onRef('i.id', '=', 'l.item_id'))
    .leftJoin('ludy_finance.stock_warehouse as w', (join) => join.onRef('w.org_id', '=', 'l.org_id').onRef('w.id', '=', 'l.warehouse_id'))
    .select([
      'l.id as listing_id',
      'l.item_id',
      'i.code as item_code',
      'i.name as item_name',
      'l.warehouse_id',
      'w.code as warehouse_code',
      'w.name as warehouse_name',
      'l.platform_item_id',
      'l.platform_sku_id',
      'l.platform_warehouse_id',
      'l.seller_sku',
      'l.safety_buffer',
      'l.last_pushed_quantity',
    ])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.connection_id', '=', connection.id)
    .where('l.enabled', '=', true)
    .orderBy('l.id', 'asc')
    .limit(MAX_LISTINGS_PER_BATCH);

  if (listingIds && listingIds.length > 0) {
    query = query.where('l.id', 'in', [...new Set(listingIds)]);
  }

  const rows = await query.execute();
  const onHandMap = await loadOnHandMap(
    ctx,
    connection.legalEntityId,
    rows.map((r) => ({ itemId: r.item_id, warehouseId: r.warehouse_id })),
  );
  const unconfirmed = await loadUnconfirmedItemIds(
    ctx,
    connection,
    rows.map((r) => ({ itemId: r.item_id, itemCode: r.item_code, platformSkuId: r.platform_sku_id, sellerSku: r.seller_sku })),
  );

  return computeMarketplaceStockPreview({
    connectionId: connection.id,
    legalEntityId: connection.legalEntityId,
    platform: connection.platform,
    stockWritebackEnabled: connection.stockWritebackEnabled,
    providerEnabled,
    listings: rows.map((r) => ({
      listingId: r.listing_id,
      itemId: r.item_id,
      itemCode: r.item_code,
      itemName: r.item_name,
      warehouseId: r.warehouse_id,
      warehouseCode: r.warehouse_code ?? null,
      warehouseName: r.warehouse_name ?? null,
      platformItemId: r.platform_item_id,
      platformSkuId: r.platform_sku_id,
      platformWarehouseId: r.platform_warehouse_id,
      sellerSku: r.seller_sku,
      onHand: onHandMap.get(`${r.item_id}:${r.warehouse_id ?? 'ALL'}`) ?? '0',
      safetyBuffer: r.safety_buffer,
      lastPushedQuantity: r.last_pushed_quantity,
      hasUnconfirmedOrders: unconfirmed.allBlocked || unconfirmed.blockedItemIds.has(r.item_id),
    })),
  });
}

// ---------------------------------------------------------------------------
// 1. Per-connection opt-in switch (R2 internal, owner/admin)
// ---------------------------------------------------------------------------
export const zMarketplaceStockWritebackSet = z.strictObject({
  connectionId: zId,
  enabled: z.boolean(),
});

export const marketplaceConnectionSetStockWriteback = defineCommand({
  name: 'finance.marketplace_connection.set_stock_writeback',
  input: zMarketplaceStockWritebackSet,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'finance.marketplace_connection', id: input.connectionId }),
  handler: async (ctx, input): Promise<{ connectionId: string; stockWritebackEnabled: boolean }> => {
    const conn = await loadConnection(ctx, input.connectionId, true);
    if (!conn) throw connectionNotFound();
    if (input.enabled && conn.status !== 'active') {
      throw new DomainError('CHANNEL_NOT_ACTIVE', 409, 'Kết nối này không còn hoạt động, hãy kết nối lại trước khi bật đồng bộ tồn kho');
    }
    await ctx.trx
      .updateTable('ludy_finance.marketplace_connection')
      .set({ stock_writeback_enabled: input.enabled })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', conn.id)
      .executeTakeFirst();
    ctx.audit({ connectionId: conn.id, enabled: input.enabled });
    return { connectionId: conn.id, stockWritebackEnabled: input.enabled };
  },
});

// ---------------------------------------------------------------------------
// 2. SKU listing mapping list & save
// ---------------------------------------------------------------------------
export interface MarketplaceStockListingView {
  readonly id: string;
  readonly connectionId: string;
  readonly legalEntityId: string;
  readonly itemId: string;
  readonly itemCode: string;
  readonly itemName: string;
  readonly warehouseId: string | null;
  readonly warehouseCode: string | null;
  readonly warehouseName: string | null;
  readonly platformItemId: string;
  readonly platformSkuId: string;
  readonly platformWarehouseId: string | null;
  readonly sellerSku: string | null;
  readonly safetyBuffer: number;
  readonly enabled: boolean;
  readonly onHand: string;
  readonly lastPushedQuantity: number | null;
  readonly lastPushedAt: string | null;
  readonly updatedAt: string;
}

export const marketplaceStockListingList = defineQuery({
  name: 'finance.marketplace_stock_listing.list',
  input: z.strictObject({
    connectionId: zId,
    includeDisabled: z.boolean().optional(),
  }),
  access: ALL,
  handler: async (ctx, input): Promise<MarketplaceStockListingView[]> => {
    const conn = await loadConnection(ctx, input.connectionId);
    if (!conn) throw connectionNotFound();
    let query = ctx.trx
      .selectFrom('ludy_finance.marketplace_stock_listing as l')
      .innerJoin('ludy_finance.stock_item as i', (join) => join.onRef('i.org_id', '=', 'l.org_id').onRef('i.id', '=', 'l.item_id'))
      .leftJoin('ludy_finance.stock_warehouse as w', (join) => join.onRef('w.org_id', '=', 'l.org_id').onRef('w.id', '=', 'l.warehouse_id'))
      .select([
        'l.id',
        'l.connection_id',
        'l.legal_entity_id',
        'l.item_id',
        'i.code as item_code',
        'i.name as item_name',
        'l.warehouse_id',
        'w.code as warehouse_code',
        'w.name as warehouse_name',
        'l.platform_item_id',
        'l.platform_sku_id',
        'l.platform_warehouse_id',
        'l.seller_sku',
        'l.safety_buffer',
        'l.enabled',
        'l.last_pushed_quantity',
        'l.last_pushed_at',
        'l.updated_at',
      ])
      .where('l.org_id', '=', ctx.orgId)
      .where('l.connection_id', '=', conn.id)
      .orderBy('l.created_at', 'desc')
      .orderBy('l.id', 'desc')
      .limit(MAX_LISTINGS_PER_BATCH);

    if (!input.includeDisabled) {
      query = query.where('l.enabled', '=', true);
    }

    const rows = await query.execute();
    const onHandMap = await loadOnHandMap(
      ctx,
      conn.legalEntityId,
      rows.map((r) => ({ itemId: r.item_id, warehouseId: r.warehouse_id })),
    );

    return rows.map((r) => ({
      id: r.id,
      connectionId: r.connection_id,
      legalEntityId: r.legal_entity_id,
      itemId: r.item_id,
      itemCode: r.item_code,
      itemName: r.item_name,
      warehouseId: r.warehouse_id,
      warehouseCode: r.warehouse_code ?? null,
      warehouseName: r.warehouse_name ?? null,
      platformItemId: r.platform_item_id,
      platformSkuId: r.platform_sku_id,
      platformWarehouseId: r.platform_warehouse_id,
      sellerSku: r.seller_sku,
      safetyBuffer: r.safety_buffer,
      enabled: r.enabled,
      onHand: onHandMap.get(`${r.item_id}:${r.warehouse_id ?? 'ALL'}`) ?? '0',
      lastPushedQuantity: r.last_pushed_quantity,
      lastPushedAt: r.last_pushed_at ? new Date(r.last_pushed_at).toISOString() : null,
      updatedAt: new Date(r.updated_at).toISOString(),
    }));
  },
});

export const zMarketplaceStockListingSave = z.strictObject({
  id: zId.optional(),
  connectionId: zId,
  itemId: zId,
  warehouseId: zId.nullable().optional(),
  platformItemId: zTrimmedText(1, 128),
  platformSkuId: zTrimmedText(1, 128),
  platformWarehouseId: zTrimmedText(1, 128).nullable().optional(),
  sellerSku: zTrimmedText(1, 128).nullable().optional(),
  safetyBuffer: z.number().int().min(0).max(1_000_000).default(0),
  enabled: z.boolean().default(true),
});

export const marketplaceStockListingSave = defineCommand({
  name: 'finance.marketplace_stock_listing.save',
  input: zMarketplaceStockListingSave,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<{ id: string; connectionId: string; created: boolean }> => {
    const conn = await loadConnection(ctx, input.connectionId);
    if (!conn) throw connectionNotFound();

    const item = await ctx.trx
      .selectFrom('ludy_finance.stock_item')
      .select(['id', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .executeTakeFirst();
    if (!item || item.legal_entity_id !== conn.legalEntityId) {
      throw new DomainError('STOCK_ITEM_NOT_FOUND', 404, 'Không tìm thấy hàng hóa thuộc pháp nhân của kết nối này');
    }

    const warehouseId = input.warehouseId ?? null;
    if (warehouseId !== null) {
      const wh = await ctx.trx
        .selectFrom('ludy_finance.stock_warehouse')
        .select(['id', 'legal_entity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', warehouseId)
        .executeTakeFirst();
      if (!wh || wh.legal_entity_id !== conn.legalEntityId) {
        throw new DomainError('STOCK_WAREHOUSE_NOT_FOUND', 404, 'Không tìm thấy kho hàng thuộc pháp nhân của kết nối này');
      }
    }

    const platformWarehouseId = input.platformWarehouseId ?? null;
    const sellerSku = input.sellerSku ?? null;

    if (input.id) {
      const existing = await ctx.trx
        .selectFrom('ludy_finance.marketplace_stock_listing')
        .select(['id', 'connection_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.id)
        .forUpdate()
        .executeTakeFirst();
      if (!existing || existing.connection_id !== conn.id) {
        throw new DomainError('MARKETPLACE_STOCK_LISTING_NOT_FOUND', 404, 'Không tìm thấy cấu hình SKU sàn này');
      }
      await ctx.trx
        .updateTable('ludy_finance.marketplace_stock_listing')
        .set({
          item_id: item.id,
          warehouse_id: warehouseId,
          platform_warehouse_id: platformWarehouseId,
          seller_sku: sellerSku,
          safety_buffer: input.safetyBuffer,
          enabled: input.enabled,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .executeTakeFirst();
      ctx.audit({ connectionId: conn.id, listingId: existing.id, itemId: item.id, enabled: input.enabled, safetyBuffer: input.safetyBuffer });
      return { id: existing.id, connectionId: conn.id, created: false };
    }

    const userId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    const existingByPlatform = await ctx.trx
      .selectFrom('ludy_finance.marketplace_stock_listing')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('connection_id', '=', conn.id)
      .where('platform_item_id', '=', input.platformItemId)
      .where('platform_sku_id', '=', input.platformSkuId)
      .forUpdate()
      .executeTakeFirst();

    if (existingByPlatform) {
      await ctx.trx
        .updateTable('ludy_finance.marketplace_stock_listing')
        .set({
          item_id: item.id,
          warehouse_id: warehouseId,
          platform_warehouse_id: platformWarehouseId,
          seller_sku: sellerSku,
          safety_buffer: input.safetyBuffer,
          enabled: input.enabled,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existingByPlatform.id)
        .executeTakeFirst();
      ctx.audit({ connectionId: conn.id, listingId: existingByPlatform.id, itemId: item.id, enabled: input.enabled, safetyBuffer: input.safetyBuffer });
      return { id: existingByPlatform.id, connectionId: conn.id, created: false };
    }

    const inserted = await ctx.trx
      .insertInto('ludy_finance.marketplace_stock_listing')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: conn.legalEntityId,
        connection_id: conn.id,
        item_id: item.id,
        warehouse_id: warehouseId,
        platform_item_id: input.platformItemId,
        platform_sku_id: input.platformSkuId,
        platform_warehouse_id: platformWarehouseId,
        seller_sku: sellerSku,
        safety_buffer: input.safetyBuffer,
        enabled: input.enabled,
        created_by: userId,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    ctx.audit({ connectionId: conn.id, listingId: inserted.id, itemId: item.id, enabled: input.enabled, safetyBuffer: input.safetyBuffer });
    return { id: inserted.id, connectionId: conn.id, created: true };
  },
});

// ---------------------------------------------------------------------------
// 3. Deterministic preview (Query, ALL)
// ---------------------------------------------------------------------------
export const marketplaceStockPreview = defineQuery({
  name: 'finance.marketplace_stock.preview',
  input: z.strictObject({
    connectionId: zId,
    listingIds: z.array(zId).max(MAX_LISTINGS_PER_BATCH).optional(),
    providerEnabled: z.boolean().optional(),
  }),
  access: ALL,
  handler: async (ctx, input): Promise<StockWritebackPreview> => {
    const conn = await loadConnection(ctx, input.connectionId);
    if (!conn) throw connectionNotFound();
    return buildLivePreview(ctx, conn, input.providerEnabled === true, input.listingIds);
  },
});

// ---------------------------------------------------------------------------
// 4. Digest-bound human approval push queue (R2 external, owner/admin)
// ---------------------------------------------------------------------------
export const zMarketplaceStockPushQueue = z.strictObject({
  connectionId: zId,
  batchDigest: zDigest,
  listingIds: z.array(zId).max(MAX_LISTINGS_PER_BATCH).optional(),
  providerEnabled: z.boolean().optional(),
});

export interface MarketplaceStockPushQueued {
  readonly batchId: string;
  readonly connectionId: string;
  readonly batchDigest: string;
  readonly status: MarketplaceStockPushBatchStatus;
  readonly totalItems: number;
}

export const marketplaceStockPushQueue = defineCommand({
  name: 'finance.marketplace_stock.push_queue',
  input: zMarketplaceStockPushQueue,
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  target: (input) => ({ type: 'finance.marketplace_connection', id: input.connectionId }),
  handler: async (ctx, input): Promise<MarketplaceStockPushQueued> => {
    const conn = await loadConnection(ctx, input.connectionId, true);
    if (!conn) throw connectionNotFound();
    if (conn.status !== 'active') {
      throw new DomainError('CHANNEL_NOT_ACTIVE', 409, 'Kết nối này không còn hoạt động, hãy kết nối lại');
    }

    const preview = await buildLivePreview(ctx, conn, input.providerEnabled === true, input.listingIds);
    if (preview.items.length === 0) {
      throw new DomainError('MARKETPLACE_STOCK_PUSH_EMPTY', 422, 'Chưa có SKU nào đang bật để đẩy tồn kho');
    }
    if (preview.blockedCount > 0) {
      throw new DomainError('MARKETPLACE_STOCK_PUSH_BLOCKED', 409, 'Có SKU đang bị chặn đẩy tồn kho, hãy kiểm tra lại bản xem trước');
    }
    if (preview.batchDigest !== input.batchDigest) {
      throw new DomainError('MARKETPLACE_STOCK_PUSH_STALE', 409, 'Số liệu tồn kho đã thay đổi từ lúc bạn xem, hãy xem trước lại trước khi đẩy');
    }

    const userId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    const batch = await ctx.trx
      .insertInto('ludy_finance.marketplace_stock_push_batch')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: conn.legalEntityId,
        connection_id: conn.id,
        batch_digest: preview.batchDigest,
        status: 'queued',
        requested_by: userId,
        requested_at: ctx.now,
        total_items: preview.items.length,
        succeeded_items: 0,
        failed_items: 0,
        ambiguous_items: 0,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    await ctx.trx
      .insertInto('ludy_finance.marketplace_stock_push_item')
      .values(
        preview.items.map((item) => ({
          org_id: ctx.orgId,
          legal_entity_id: conn.legalEntityId,
          batch_id: batch.id,
          listing_id: item.listingId,
          item_id: item.itemId,
          warehouse_id: item.warehouseId,
          expected_on_hand: item.onHand,
          safety_buffer: item.safetyBuffer,
          pushed_quantity: item.pushableQuantity,
          status: 'queued' as const,
          updated_at: ctx.now,
        })),
      )
      .execute();

    await ctx.emit(MARKETPLACE_STOCK_PUSH_REQUESTED, { connection_id: conn.id, batch_id: batch.id });
    ctx.audit({ connectionId: conn.id, batchId: batch.id, totalItems: preview.items.length });
    return {
      batchId: batch.id,
      connectionId: conn.id,
      batchDigest: preview.batchDigest,
      status: 'queued',
      totalItems: preview.items.length,
    };
  },
});

// ---------------------------------------------------------------------------
// 5. Push batch history list & detail (Queries, ALL)
// ---------------------------------------------------------------------------
export interface MarketplaceStockPushBatchSummary {
  readonly id: string;
  readonly connectionId: string;
  readonly legalEntityId: string;
  readonly batchDigest: string;
  readonly status: MarketplaceStockPushBatchStatus;
  readonly requestedBy: string | null;
  readonly requestedAt: string;
  readonly completedAt: string | null;
  readonly totalItems: number;
  readonly succeededItems: number;
  readonly failedItems: number;
  readonly ambiguousItems: number;
}

export interface MarketplaceStockPushItemView {
  readonly id: string;
  readonly batchId: string;
  readonly listingId: string;
  readonly itemId: string;
  readonly itemCode: string;
  readonly itemName: string;
  readonly warehouseId: string | null;
  readonly platformItemId: string;
  readonly platformSkuId: string;
  readonly sellerSku: string | null;
  readonly expectedOnHand: string;
  readonly safetyBuffer: number;
  readonly pushedQuantity: number;
  readonly status: MarketplaceStockPushItemStatus;
  readonly errorCode: string | null;
  readonly providerRequestId: string | null;
  readonly sentAt: string | null;
  readonly completedAt: string | null;
}

export interface MarketplaceStockPushBatchDetail extends MarketplaceStockPushBatchSummary {
  readonly items: readonly MarketplaceStockPushItemView[];
}

export const marketplaceStockPushList = defineQuery({
  name: 'finance.marketplace_stock.push_list',
  input: z.strictObject({
    connectionId: zId,
    limit: z.number().int().min(1).max(STOCK_PUSH_LIST_LIMIT).optional(),
  }),
  access: ALL,
  handler: async (ctx, input): Promise<MarketplaceStockPushBatchSummary[]> => {
    const conn = await loadConnection(ctx, input.connectionId);
    if (!conn) throw connectionNotFound();
    const rows = await ctx.trx
      .selectFrom('ludy_finance.marketplace_stock_push_batch')
      .select([
        'id',
        'connection_id',
        'legal_entity_id',
        'batch_digest',
        'status',
        'requested_by',
        'requested_at',
        'completed_at',
        'total_items',
        'succeeded_items',
        'failed_items',
        'ambiguous_items',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('connection_id', '=', conn.id)
      .orderBy('requested_at', 'desc')
      .orderBy('id', 'desc')
      .limit(input.limit ?? 50)
      .execute();

    return rows.map((r) => ({
      id: r.id,
      connectionId: r.connection_id,
      legalEntityId: r.legal_entity_id,
      batchDigest: r.batch_digest,
      status: r.status,
      requestedBy: r.requested_by,
      requestedAt: new Date(r.requested_at).toISOString(),
      completedAt: r.completed_at ? new Date(r.completed_at).toISOString() : null,
      totalItems: r.total_items,
      succeededItems: r.succeeded_items,
      failedItems: r.failed_items,
      ambiguousItems: r.ambiguous_items,
    }));
  },
});

export const marketplaceStockPushGet = defineQuery({
  name: 'finance.marketplace_stock.push_get',
  input: z.strictObject({ batchId: zId }),
  access: ALL,
  handler: async (ctx, input): Promise<MarketplaceStockPushBatchDetail> => {
    const batch = await ctx.trx
      .selectFrom('ludy_finance.marketplace_stock_push_batch')
      .select([
        'id',
        'connection_id',
        'legal_entity_id',
        'batch_digest',
        'status',
        'requested_by',
        'requested_at',
        'completed_at',
        'total_items',
        'succeeded_items',
        'failed_items',
        'ambiguous_items',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.batchId)
      .executeTakeFirst();
    if (!batch) {
      throw new DomainError('MARKETPLACE_STOCK_PUSH_BATCH_NOT_FOUND', 404, 'Không tìm thấy đợt đẩy tồn kho này');
    }

    const items = await ctx.trx
      .selectFrom('ludy_finance.marketplace_stock_push_item as pi')
      .innerJoin('ludy_finance.marketplace_stock_listing as l', (join) => join.onRef('l.org_id', '=', 'pi.org_id').onRef('l.id', '=', 'pi.listing_id'))
      .innerJoin('ludy_finance.stock_item as i', (join) => join.onRef('i.org_id', '=', 'pi.org_id').onRef('i.id', '=', 'pi.item_id'))
      .select([
        'pi.id',
        'pi.batch_id',
        'pi.listing_id',
        'pi.item_id',
        'i.code as item_code',
        'i.name as item_name',
        'pi.warehouse_id',
        'l.platform_item_id',
        'l.platform_sku_id',
        'l.seller_sku',
        'pi.expected_on_hand',
        'pi.safety_buffer',
        'pi.pushed_quantity',
        'pi.status',
        'pi.error_code',
        'pi.provider_request_id',
        'pi.sent_at',
        'pi.completed_at',
      ])
      .where('pi.org_id', '=', ctx.orgId)
      .where('pi.batch_id', '=', batch.id)
      .orderBy('pi.id', 'asc')
      .execute();

    return {
      id: batch.id,
      connectionId: batch.connection_id,
      legalEntityId: batch.legal_entity_id,
      batchDigest: batch.batch_digest,
      status: batch.status,
      requestedBy: batch.requested_by,
      requestedAt: new Date(batch.requested_at).toISOString(),
      completedAt: batch.completed_at ? new Date(batch.completed_at).toISOString() : null,
      totalItems: batch.total_items,
      succeededItems: batch.succeeded_items,
      failedItems: batch.failed_items,
      ambiguousItems: batch.ambiguous_items,
      items: items.map((r) => ({
        id: r.id,
        batchId: r.batch_id,
        listingId: r.listing_id,
        itemId: r.item_id,
        itemCode: r.item_code,
        itemName: r.item_name,
        warehouseId: r.warehouse_id,
        platformItemId: r.platform_item_id,
        platformSkuId: r.platform_sku_id,
        sellerSku: r.seller_sku,
        expectedOnHand: r.expected_on_hand,
        safetyBuffer: r.safety_buffer,
        pushedQuantity: r.pushed_quantity,
        status: r.status,
        errorCode: r.error_code,
        providerRequestId: r.provider_request_id,
        sentAt: r.sent_at ? new Date(r.sent_at).toISOString() : null,
        completedAt: r.completed_at ? new Date(r.completed_at).toISOString() : null,
      })),
    };
  },
});

// ---------------------------------------------------------------------------
// 6. Worker commit-before-send commands (system only)
// ---------------------------------------------------------------------------
async function rollupBatch(ctx: CommandContext, batchId: string): Promise<MarketplaceStockPushBatchStatus> {
  const { rows } = await sql<{ status: MarketplaceStockPushItemStatus; cnt: string }>`
    SELECT status, pg_catalog.count(*)::text AS cnt
    FROM ludy_finance.marketplace_stock_push_item
    WHERE org_id = ${ctx.orgId}::uuid AND batch_id = ${batchId}::uuid
    GROUP BY status`.execute(ctx.trx);

  let queued = 0;
  let sending = 0;
  let succeeded = 0;
  let failed = 0;
  let ambiguous = 0;
  for (const r of rows) {
    const n = Number(r.cnt);
    if (r.status === 'queued') queued += n;
    else if (r.status === 'sending') sending += n;
    else if (r.status === 'succeeded') succeeded += n;
    else if (r.status === 'failed') failed += n;
    else if (r.status === 'ambiguous') ambiguous += n;
  }

  let nextStatus: MarketplaceStockPushBatchStatus;
  let completedAt: Date | null = null;
  if (queued > 0 || sending > 0) {
    nextStatus = 'running';
  } else if (failed === 0 && ambiguous === 0) {
    nextStatus = 'completed';
    completedAt = ctx.now;
  } else if (succeeded === 0) {
    nextStatus = 'failed';
    completedAt = ctx.now;
  } else {
    nextStatus = 'partial';
    completedAt = ctx.now;
  }

  await ctx.trx
    .updateTable('ludy_finance.marketplace_stock_push_batch')
    .set({
      status: nextStatus,
      completed_at: completedAt,
      succeeded_items: succeeded,
      failed_items: failed,
      ambiguous_items: ambiguous,
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', batchId)
    .executeTakeFirst();

  return nextStatus;
}

export type MarketplaceStockPushBeginResult =
  | { readonly action: 'none'; readonly reason: 'not_found' | 'not_active' | 'writeback_disabled' | 'nothing' }
  | {
      readonly action: 'send';
      readonly callKey: string;
      readonly channelConnectionId: string;
      readonly provider: string;
      readonly platform: MarketplacePlatformKey;
      readonly batchId: string;
      readonly pushItemId: string;
      readonly listingId: string;
      readonly platformItemId: string;
      readonly platformSkuId: string;
      readonly platformWarehouseId: string | null;
      readonly sellerSku: string | null;
      readonly quantity: number;
    };

export const marketplaceStockPushBegin = defineCommand({
  name: 'finance.marketplace_stock.push_begin',
  input: z.strictObject({
    connectionId: zId,
    batchId: zId.optional(),
  }),
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  handler: async (ctx, input): Promise<MarketplaceStockPushBeginResult> => {
    const conn = await loadConnection(ctx, input.connectionId, true);
    if (!conn) return { action: 'none', reason: 'not_found' };
    if (conn.status !== 'active') return { action: 'none', reason: 'not_active' };
    if (!conn.stockWritebackEnabled) return { action: 'none', reason: 'writeback_disabled' };

    // Sweep stale `sending` rows older than STOCK_PUSH_IN_FLIGHT_SECONDS into `ambiguous` (never auto-retried).
    const cutoff = new Date(ctx.now.getTime() - STOCK_PUSH_IN_FLIGHT_SECONDS * 1000);
    const swept = await ctx.trx
      .updateTable('ludy_finance.marketplace_stock_push_item as pi')
      .set({ status: 'ambiguous', error_code: 'LOST_ANSWER', completed_at: ctx.now, updated_at: ctx.now })
      .where('pi.org_id', '=', ctx.orgId)
      .where('pi.status', '=', 'sending')
      .where('pi.updated_at', '<', cutoff)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('ludy_finance.marketplace_stock_push_batch as b')
            .select('b.id')
            .whereRef('b.org_id', '=', 'pi.org_id')
            .whereRef('b.id', '=', 'pi.batch_id')
            .where('b.connection_id', '=', conn.id),
        ),
      )
      .returning(['pi.id', 'pi.batch_id'])
      .execute();
    if (swept.length > 0) {
      await ctx.trx
        .updateTable('ludy_kernel.external_call')
        .set({ state: 'ambiguous', error_kind: 'unknown', error_code: 'LOST_ANSWER', updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where(
          'key',
          'in',
          swept.map((s) => `marketplace_stock_push:${s.id}`),
        )
        .where('state', 'in', ['started', 'ambiguous'])
        .executeTakeFirst();
      for (const batchId of new Set(swept.map((s) => s.batch_id))) {
        await rollupBatch(ctx, batchId);
      }
    }

    for (let attempt = 0; attempt < 20; attempt++) {
      let nextQuery = ctx.trx
        .selectFrom('ludy_finance.marketplace_stock_push_item as pi')
        .innerJoin('ludy_finance.marketplace_stock_push_batch as b', (join) => join.onRef('b.org_id', '=', 'pi.org_id').onRef('b.id', '=', 'pi.batch_id'))
        .innerJoin('ludy_finance.marketplace_stock_listing as l', (join) => join.onRef('l.org_id', '=', 'pi.org_id').onRef('l.id', '=', 'pi.listing_id'))
        .select([
          'pi.id as push_item_id',
          'pi.batch_id',
          'pi.listing_id',
          'pi.pushed_quantity',
          'l.platform_item_id',
          'l.platform_sku_id',
          'l.platform_warehouse_id',
          'l.seller_sku',
        ])
        .where('pi.org_id', '=', ctx.orgId)
        .where('b.connection_id', '=', conn.id)
        .where('pi.status', '=', 'queued')
        .orderBy('b.requested_at', 'asc')
        .orderBy('pi.id', 'asc')
        .limit(1)
        .forUpdate('pi');

      if (input.batchId) {
        nextQuery = nextQuery.where('pi.batch_id', '=', input.batchId);
      }

      const next = await nextQuery.executeTakeFirst();
      if (!next) return { action: 'none', reason: 'nothing' };

      const callKey = `marketplace_stock_push:${next.push_item_id}`;
      const insertedCall = await ctx.trx
        .insertInto('ludy_kernel.external_call')
        .values({
          org_id: ctx.orgId,
          key: callKey,
          module: 'finance',
          target: 'marketplace_stock',
          step: 'update_stock',
          retry_safety: 'reconcile_only',
          started_at: ctx.now,
        })
        .onConflict((oc) => oc.columns(['org_id', 'key']).doNothing())
        .returning('id')
        .executeTakeFirst();

      if (!insertedCall) {
        // Already attempted once: never blindly resend; mark both item and external_call ambiguous, roll up, and advance to the next queued item.
        await ctx.trx
          .updateTable('ludy_finance.marketplace_stock_push_item')
          .set({ status: 'ambiguous', error_code: 'CALL_ALREADY_STARTED', completed_at: ctx.now, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', next.push_item_id)
          .where('status', '=', 'queued')
          .executeTakeFirst();
        await ctx.trx
          .updateTable('ludy_kernel.external_call')
          .set({ state: 'ambiguous', error_kind: 'unknown', error_code: 'CALL_ALREADY_STARTED', updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('key', '=', callKey)
          .where('state', '=', 'started')
          .executeTakeFirst();
        await rollupBatch(ctx, next.batch_id);
        continue;
      }

      await ctx.trx
        .updateTable('ludy_finance.marketplace_stock_push_batch')
        .set({ status: 'running', updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', next.batch_id)
        .where('status', '=', 'queued')
        .executeTakeFirst();

      await ctx.trx
        .updateTable('ludy_finance.marketplace_stock_push_item')
        .set({ status: 'sending', sent_at: ctx.now, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', next.push_item_id)
        .where('status', '=', 'queued')
        .executeTakeFirst();

      ctx.audit({ connectionId: conn.id, batchId: next.batch_id, pushItemId: next.push_item_id });
      return {
        action: 'send',
        callKey,
        channelConnectionId: conn.channelConnectionId,
        provider: conn.provider,
        platform: conn.platform,
        batchId: next.batch_id,
        pushItemId: next.push_item_id,
        listingId: next.listing_id,
        platformItemId: next.platform_item_id,
        platformSkuId: next.platform_sku_id,
        platformWarehouseId: next.platform_warehouse_id,
        sellerSku: next.seller_sku,
        quantity: next.pushed_quantity,
      };
    }

    return { action: 'none', reason: 'nothing' };
  },
});

export const zMarketplaceStockPushRecord = z.strictObject({
  connectionId: zId,
  pushItemId: zId,
  callKey: z.string().min(1).max(200),
  outcome: z.enum(['succeeded', 'failed', 'ambiguous']),
  errorCode: z.string().max(128).nullable(),
  providerRequestId: z.string().max(128).nullable(),
});

export const marketplaceStockPushRecord = defineCommand({
  name: 'finance.marketplace_stock.push_record',
  input: zMarketplaceStockPushRecord,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ applied: boolean; batchStatus: MarketplaceStockPushBatchStatus | null }> => {
    const item = await ctx.trx
      .selectFrom('ludy_finance.marketplace_stock_push_item as pi')
      .innerJoin('ludy_finance.marketplace_stock_push_batch as b', (join) => join.onRef('b.org_id', '=', 'pi.org_id').onRef('b.id', '=', 'pi.batch_id'))
      .select(['pi.id', 'pi.batch_id', 'pi.listing_id', 'pi.pushed_quantity', 'pi.status', 'pi.error_code'])
      .where('pi.org_id', '=', ctx.orgId)
      .where('pi.id', '=', input.pushItemId)
      .where('b.connection_id', '=', input.connectionId)
      .forUpdate('pi')
      .executeTakeFirst();

    const canApply = item && (item.status === 'sending' || (item.status === 'ambiguous' && item.error_code === 'LOST_ANSWER'));
    if (!canApply) {
      return { applied: false, batchStatus: null };
    }

    await ctx.trx
      .updateTable('ludy_finance.marketplace_stock_push_item')
      .set({
        status: input.outcome,
        error_code: input.errorCode,
        provider_request_id: input.providerRequestId,
        completed_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', item.id)
      .where('status', 'in', ['sending', 'ambiguous'])
      .executeTakeFirst();

    if (input.outcome === 'succeeded') {
      await ctx.trx
        .updateTable('ludy_finance.marketplace_stock_listing')
        .set({
          last_pushed_quantity: item.pushed_quantity,
          last_pushed_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', item.listing_id)
        .executeTakeFirst();
    }

    const callSet =
      input.outcome === 'succeeded'
        ? { state: 'succeeded' as const, finished_at: ctx.now, updated_at: ctx.now }
        : input.outcome === 'failed'
          ? { state: 'failed' as const, error_kind: 'bad_request' as const, error_code: input.errorCode ?? 'FAILED', finished_at: ctx.now, updated_at: ctx.now }
          : { state: 'ambiguous' as const, error_kind: 'unknown' as const, error_code: input.errorCode ?? 'AMBIGUOUS', updated_at: ctx.now };

    await ctx.trx
      .updateTable('ludy_kernel.external_call')
      .set(callSet)
      .where('org_id', '=', ctx.orgId)
      .where('key', '=', input.callKey)
      .where('state', 'in', ['started', 'ambiguous'])
      .executeTakeFirst();

    const batchStatus = await rollupBatch(ctx, item.batch_id);
    ctx.audit({ connectionId: input.connectionId, batchId: item.batch_id, pushItemId: item.id, outcome: input.outcome });
    return { applied: true, batchStatus };
  },
});

export const marketplaceStockWritebackCommands = [
  marketplaceConnectionSetStockWriteback,
  marketplaceStockListingSave,
  marketplaceStockPushQueue,
  marketplaceStockPushBegin,
  marketplaceStockPushRecord,
];

export const marketplaceStockWritebackQueries = [
  marketplaceStockListingList,
  marketplaceStockPreview,
  marketplaceStockPushList,
  marketplaceStockPushGet,
];
