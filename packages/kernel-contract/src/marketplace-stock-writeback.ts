// SPDX-License-Identifier: AGPL-3.0-only
// RPC contract schemas for marketplace stock write-back (#7360, Build 14e-1, Refs #2525, #2499; plan docs/plan/stock-marketplace-writeback.md).
import { z } from 'zod';
import { zMarketplacePlatform } from './marketplace.ts';
import { zId } from './schemas.ts';
import { STOCK_SURPLUS_NOTE_STATES } from './stock.ts';

const zDigest = z.string().regex(/^[0-9a-f]{64}$/);
const zTrimmedText = (min: number, max: number) => z.string().trim().min(min).max(max);

export const MARKETPLACE_STOCK_WRITEBACK_BLOCKERS = [
  'BLOCKED_NEGATIVE_STOCK',
  'BLOCKED_UNCONFIRMED_ORDERS',
  'BLOCKED_WRITEBACK_DISABLED',
] as const;
export const zMarketplaceStockWritebackBlocker = z.enum(MARKETPLACE_STOCK_WRITEBACK_BLOCKERS);

export const MARKETPLACE_STOCK_WRITEBACK_WARNINGS = ['WARN_ZERO_OUT'] as const;
export const zMarketplaceStockWritebackWarning = z.enum(MARKETPLACE_STOCK_WRITEBACK_WARNINGS);

export const MARKETPLACE_STOCK_BATCH_STATUSES = ['queued', 'running', 'completed', 'partial', 'failed'] as const;
export const zMarketplaceStockBatchStatus = z.enum(MARKETPLACE_STOCK_BATCH_STATUSES);

export const MARKETPLACE_STOCK_ITEM_STATUSES = ['queued', 'sending', 'succeeded', 'failed', 'ambiguous'] as const;
export const zMarketplaceStockItemStatus = z.enum(MARKETPLACE_STOCK_ITEM_STATUSES);

export const zMarketplaceStockWritebackSetInput = z.strictObject({
  connectionId: zId,
  enabled: z.boolean(),
});
export const zMarketplaceStockWritebackSetResult = z.object({
  connectionId: zId,
  stockWritebackEnabled: z.boolean(),
});
export type MarketplaceStockWritebackSetResult = z.infer<typeof zMarketplaceStockWritebackSetResult>;

export const zMarketplaceStockListingListInput = z.strictObject({
  connectionId: zId,
  includeDisabled: z.boolean().optional(),
});

export const zMarketplaceStockListing = z.object({
  id: zId,
  connectionId: zId,
  legalEntityId: zId,
  itemId: zId,
  itemCode: z.string(),
  itemName: z.string(),
  warehouseId: zId.nullable(),
  warehouseCode: z.string().nullable(),
  warehouseName: z.string().nullable(),
  platformItemId: z.string(),
  platformSkuId: z.string(),
  platformWarehouseId: z.string().nullable(),
  sellerSku: z.string().nullable(),
  safetyBuffer: z.number().int().nonnegative(),
  enabled: z.boolean(),
  onHand: z.string(),
  lastPushedQuantity: z.number().int().nonnegative().nullable(),
  lastPushedAt: z.iso.datetime({ offset: true }).nullable(),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type MarketplaceStockListing = z.infer<typeof zMarketplaceStockListing>;

export const zMarketplaceStockListingSaveInput = z.strictObject({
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
export const zMarketplaceStockListingSaveResult = z.object({
  id: zId,
  connectionId: zId,
  created: z.boolean(),
});
export type MarketplaceStockListingSaveResult = z.infer<typeof zMarketplaceStockListingSaveResult>;

export const zMarketplaceStockPreviewInput = z.strictObject({
  connectionId: zId,
  listingIds: z.array(zId).max(500).optional(),
});

export const zMarketplaceStockPreviewItem = z.object({
  listingId: zId,
  itemId: zId,
  itemCode: z.string(),
  itemName: z.string(),
  warehouseId: zId.nullable(),
  warehouseCode: z.string().nullable(),
  warehouseName: z.string().nullable(),
  platformItemId: z.string(),
  platformSkuId: z.string(),
  platformWarehouseId: z.string().nullable(),
  sellerSku: z.string().nullable(),
  onHand: z.string(),
  safetyBuffer: z.number().int().nonnegative(),
  pushableQuantity: z.number().int().nonnegative(),
  lastPushedQuantity: z.number().int().nonnegative().nullable(),
  blockers: z.array(zMarketplaceStockWritebackBlocker),
  warnings: z.array(zMarketplaceStockWritebackWarning),
});

export const zMarketplaceStockPreview = z.object({
  connectionId: zId,
  legalEntityId: zId,
  platform: zMarketplacePlatform,
  stockWritebackEnabled: z.boolean(),
  providerEnabled: z.boolean(),
  batchDigest: zDigest,
  items: z.array(zMarketplaceStockPreviewItem),
  totalItems: z.number().int().nonnegative(),
  blockedCount: z.number().int().nonnegative(),
  zeroOutWarningCount: z.number().int().nonnegative(),
  canQueue: z.boolean(),
});
export type MarketplaceStockPreview = z.infer<typeof zMarketplaceStockPreview>;

export const zMarketplaceStockPushQueueInput = z.strictObject({
  connectionId: zId,
  batchDigest: zDigest,
  listingIds: z.array(zId).max(500).optional(),
  idempotencyKey: zId.optional(),
});
export const zMarketplaceStockPushQueued = z.object({
  batchId: zId,
  connectionId: zId,
  batchDigest: zDigest,
  status: zMarketplaceStockBatchStatus,
  totalItems: z.number().int().positive(),
});
export type MarketplaceStockPushQueuedResult = z.infer<typeof zMarketplaceStockPushQueued>;

export const zMarketplaceStockPushListInput = z.strictObject({
  connectionId: zId,
  limit: z.number().int().min(1).max(200).optional(),
});

export const zMarketplaceStockPushBatchSummary = z.object({
  id: zId,
  connectionId: zId,
  legalEntityId: zId,
  batchDigest: zDigest,
  status: zMarketplaceStockBatchStatus,
  requestedBy: zId.nullable(),
  requestedAt: z.iso.datetime({ offset: true }),
  completedAt: z.iso.datetime({ offset: true }).nullable(),
  totalItems: z.number().int().positive(),
  succeededItems: z.number().int().nonnegative(),
  failedItems: z.number().int().nonnegative(),
  ambiguousItems: z.number().int().nonnegative(),
});
export type MarketplaceStockPushBatchSummaryResult = z.infer<typeof zMarketplaceStockPushBatchSummary>;

export const zMarketplaceStockPushItem = z.object({
  id: zId,
  batchId: zId,
  listingId: zId,
  itemId: zId,
  itemCode: z.string(),
  itemName: z.string(),
  warehouseId: zId.nullable(),
  platformItemId: z.string(),
  platformSkuId: z.string(),
  sellerSku: z.string().nullable(),
  expectedOnHand: z.string(),
  safetyBuffer: z.number().int().nonnegative(),
  pushedQuantity: z.number().int().nonnegative(),
  status: zMarketplaceStockItemStatus,
  errorCode: z.string().nullable(),
  providerRequestId: z.string().nullable(),
  sentAt: z.iso.datetime({ offset: true }).nullable(),
  completedAt: z.iso.datetime({ offset: true }).nullable(),
});

export const zMarketplaceStockPushBatchDetail = zMarketplaceStockPushBatchSummary.extend({
  items: z.array(zMarketplaceStockPushItem),
});
export type MarketplaceStockPushBatchDetailResult = z.infer<typeof zMarketplaceStockPushBatchDetail>;

export const zMarketplaceStockAnomalyBriefInput = z.strictObject({
  connectionId: zId,
  lang: z.enum(['vi', 'en']).optional(),
});
export type MarketplaceStockAnomalyBriefInput = z.infer<typeof zMarketplaceStockAnomalyBriefInput>;

export const zMarketplaceStockAnomalyBriefResult = z.object({
  connectionId: zId,
  platform: zMarketplacePlatform,
  stockWritebackEnabled: z.boolean(),
  providerEnabled: z.boolean(),
  totalItems: z.number().int().nonnegative(),
  blockedCount: z.number().int().nonnegative(),
  zeroOutWarningCount: z.number().int().nonnegative(),
  recentFailedCount: z.number().int().nonnegative(),
  recentAmbiguousCount: z.number().int().nonnegative(),
  ai: z.enum(STOCK_SURPLUS_NOTE_STATES),
  summary: z.string(),
});
export type MarketplaceStockAnomalyBriefResult = z.infer<typeof zMarketplaceStockAnomalyBriefResult>;
