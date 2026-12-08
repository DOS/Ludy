// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic calculator for marketplace stock write-back (#7360, Build 14e-1, Refs #2525, #2499; plan docs/plan/stock-marketplace-writeback.md).
// Uses decimal.js (via @ludy/l10n-vn money()) exclusively; computes pushable = max(0, floor(on_hand - safety_buffer)),
// fail-closed blockers, zero-out warnings, and a canonical SHA-256 batchDigest bound to human R2 approval.
import { createHash } from 'node:crypto';
import type { MarketplacePlatformKey } from './marketplace-provider.ts';
import { money } from '@ludy/l10n-vn';

export const STOCK_WRITEBACK_BLOCKERS = [
  'BLOCKED_NEGATIVE_STOCK',
  'BLOCKED_UNCONFIRMED_ORDERS',
  'BLOCKED_WRITEBACK_DISABLED',
] as const;
export type StockWritebackBlocker = (typeof STOCK_WRITEBACK_BLOCKERS)[number];

export const STOCK_WRITEBACK_WARNINGS = ['WARN_ZERO_OUT'] as const;
export type StockWritebackWarning = (typeof STOCK_WRITEBACK_WARNINGS)[number];

export interface StockWritebackCalcListingInput {
  readonly listingId: string;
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
  readonly onHand: string;
  readonly safetyBuffer: number;
  readonly lastPushedQuantity: number | null;
  readonly hasUnconfirmedOrders: boolean;
}

export interface StockWritebackPreviewItem {
  readonly listingId: string;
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
  readonly onHand: string;
  readonly safetyBuffer: number;
  readonly pushableQuantity: number;
  readonly lastPushedQuantity: number | null;
  readonly blockers: readonly StockWritebackBlocker[];
  readonly warnings: readonly StockWritebackWarning[];
}

export interface StockWritebackPreview {
  readonly connectionId: string;
  readonly legalEntityId: string;
  readonly platform: MarketplacePlatformKey;
  readonly stockWritebackEnabled: boolean;
  readonly providerEnabled: boolean;
  readonly batchDigest: string;
  readonly items: readonly StockWritebackPreviewItem[];
  readonly totalItems: number;
  readonly blockedCount: number;
  readonly zeroOutWarningCount: number;
  readonly canQueue: boolean;
}

export function computePushableQuantity(onHand: string, safetyBuffer: number): number {
  const onHandDec = money(onHand);
  const bufferDec = money(String(Math.max(0, Math.trunc(safetyBuffer))));
  const floored = onHandDec.minus(bufferDec).floor();
  if (floored.isNegative() || floored.isZero()) return 0;
  return floored.toNumber();
}

export function computeMarketplaceStockPreview(input: {
  readonly connectionId: string;
  readonly legalEntityId: string;
  readonly platform: MarketplacePlatformKey;
  readonly stockWritebackEnabled: boolean;
  readonly providerEnabled: boolean;
  readonly listings: readonly StockWritebackCalcListingInput[];
}): StockWritebackPreview {
  const sorted = [...input.listings].sort((a, b) => a.listingId.localeCompare(b.listingId));
  const writebackDisabled = !input.stockWritebackEnabled || !input.providerEnabled;

  const items: StockWritebackPreviewItem[] = sorted.map((listing) => {
    const onHandDec = money(listing.onHand);
    const pushableQuantity = computePushableQuantity(listing.onHand, listing.safetyBuffer);
    const blockers: StockWritebackBlocker[] = [];
    if (writebackDisabled) blockers.push('BLOCKED_WRITEBACK_DISABLED');
    if (onHandDec.isNegative()) blockers.push('BLOCKED_NEGATIVE_STOCK');
    if (listing.hasUnconfirmedOrders) blockers.push('BLOCKED_UNCONFIRMED_ORDERS');

    const warnings: StockWritebackWarning[] = [];
    if (pushableQuantity === 0 && listing.lastPushedQuantity !== null && listing.lastPushedQuantity > 0) {
      warnings.push('WARN_ZERO_OUT');
    }

    return {
      listingId: listing.listingId,
      itemId: listing.itemId,
      itemCode: listing.itemCode,
      itemName: listing.itemName,
      warehouseId: listing.warehouseId,
      warehouseCode: listing.warehouseCode,
      warehouseName: listing.warehouseName,
      platformItemId: listing.platformItemId,
      platformSkuId: listing.platformSkuId,
      platformWarehouseId: listing.platformWarehouseId,
      sellerSku: listing.sellerSku,
      onHand: onHandDec.toFixed(4),
      safetyBuffer: listing.safetyBuffer,
      pushableQuantity,
      lastPushedQuantity: listing.lastPushedQuantity,
      blockers,
      warnings,
    };
  });

  const canonical = {
    v: 1,
    connectionId: input.connectionId,
    platform: input.platform,
    stockWritebackEnabled: input.stockWritebackEnabled,
    providerEnabled: input.providerEnabled,
    items: items.map((item) => ({
      listingId: item.listingId,
      itemId: item.itemId,
      warehouseId: item.warehouseId,
      platformItemId: item.platformItemId,
      platformSkuId: item.platformSkuId,
      platformWarehouseId: item.platformWarehouseId,
      onHand: item.onHand,
      safetyBuffer: item.safetyBuffer,
      pushableQuantity: item.pushableQuantity,
      blockers: [...item.blockers].sort(),
      warnings: [...item.warnings].sort(),
    })),
  };

  const batchDigest = createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
  const blockedCount = items.filter((item) => item.blockers.length > 0).length;
  const zeroOutWarningCount = items.filter((item) => item.warnings.includes('WARN_ZERO_OUT')).length;

  return {
    connectionId: input.connectionId,
    legalEntityId: input.legalEntityId,
    platform: input.platform,
    stockWritebackEnabled: input.stockWritebackEnabled,
    providerEnabled: input.providerEnabled,
    batchDigest,
    items,
    totalItems: items.length,
    blockedCount,
    zeroOutWarningCount,
    canQueue: items.length > 0 && blockedCount === 0,
  };
}
