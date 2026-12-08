// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for deterministic marketplace stock write-back calculator and offline sandbox writer (#7360, Build 14e-1).
import { describe, expect, it } from 'vitest';
import {
  computeMarketplaceStockPreview,
  computePushableQuantity,
  type StockWritebackCalcListingInput,
} from '../src/marketplace-stock-calc.ts';
import { sandboxMarketplaceStockWriter } from '../src/marketplace-stock-writer.ts';

const baseListing = (overrides: Partial<StockWritebackCalcListingInput> = {}): StockWritebackCalcListingInput => ({
  listingId: '00000000-0000-7000-8000-000000000001',
  itemId: '00000000-0000-7000-8000-000000000010',
  itemCode: 'SP-001',
  itemName: 'Ao thun cotton',
  warehouseId: null,
  warehouseCode: null,
  warehouseName: null,
  platformItemId: 'ITEM-1',
  platformSkuId: 'SKU-1',
  platformWarehouseId: null,
  sellerSku: 'SP-001',
  onHand: '15.7500',
  safetyBuffer: 2,
  lastPushedQuantity: 10,
  hasUnconfirmedOrders: false,
  ...overrides,
});

describe('computePushableQuantity', () => {
  it('computes floor(on_hand - safety_buffer) with decimal.js precision and clamps at 0', () => {
    expect(computePushableQuantity('15.7500', 2)).toBe(13);
    expect(computePushableQuantity('10.0000', 10)).toBe(0);
    expect(computePushableQuantity('5.9999', 6)).toBe(0);
    expect(computePushableQuantity('-3.5000', 0)).toBe(0);
    expect(computePushableQuantity('0.3', 0)).toBe(0);
    expect(computePushableQuantity('1000.9999', 1)).toBe(999);
  });
});

describe('computeMarketplaceStockPreview', () => {
  const connId = '00000000-0000-7000-8000-000000000100';
  const entityId = '00000000-0000-7000-8000-000000000200';

  it('produces deterministic SHA-256 batchDigest regardless of input order and detects changes', () => {
    const a = baseListing({ listingId: '00000000-0000-7000-8000-000000000002', onHand: '12' });
    const b = baseListing({ listingId: '00000000-0000-7000-8000-000000000001', onHand: '8.0000' });

    const p1 = computeMarketplaceStockPreview({
      connectionId: connId,
      legalEntityId: entityId,
      platform: 'shopee',
      stockWritebackEnabled: true,
      providerEnabled: true,
      listings: [a, b],
    });
    const p2 = computeMarketplaceStockPreview({
      connectionId: connId,
      legalEntityId: entityId,
      platform: 'shopee',
      stockWritebackEnabled: true,
      providerEnabled: true,
      listings: [b, a],
    });

    expect(p1.batchDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(p1.batchDigest).toBe(p2.batchDigest);
    expect(p1.canQueue).toBe(true);
    expect(p1.blockedCount).toBe(0);

    const p3 = computeMarketplaceStockPreview({
      connectionId: connId,
      legalEntityId: entityId,
      platform: 'shopee',
      stockWritebackEnabled: true,
      providerEnabled: true,
      listings: [baseListing({ listingId: a.listingId, onHand: '11' }), b],
    });
    expect(p3.batchDigest).not.toBe(p1.batchDigest);

    const pDisabledConn = computeMarketplaceStockPreview({
      connectionId: connId,
      legalEntityId: entityId,
      platform: 'shopee',
      stockWritebackEnabled: false,
      providerEnabled: true,
      listings: [a, b],
    });
    expect(pDisabledConn.batchDigest).not.toBe(p1.batchDigest);

    const pDisabledProvider = computeMarketplaceStockPreview({
      connectionId: connId,
      legalEntityId: entityId,
      platform: 'shopee',
      stockWritebackEnabled: true,
      providerEnabled: false,
      listings: [a, b],
    });
    expect(pDisabledProvider.batchDigest).not.toBe(p1.batchDigest);
    expect(pDisabledProvider.batchDigest).not.toBe(pDisabledConn.batchDigest);
  });

  it('raises fail-closed blockers for disabled writeback, negative stock, and unconfirmed orders', () => {
    const p = computeMarketplaceStockPreview({
      connectionId: connId,
      legalEntityId: entityId,
      platform: 'tiktok_shop',
      stockWritebackEnabled: false,
      providerEnabled: true,
      listings: [
        baseListing({ onHand: '-2', hasUnconfirmedOrders: true }),
      ],
    });

    expect(p.canQueue).toBe(false);
    expect(p.blockedCount).toBe(1);
    expect(p.items[0]?.blockers).toEqual([
      'BLOCKED_WRITEBACK_DISABLED',
      'BLOCKED_NEGATIVE_STOCK',
      'BLOCKED_UNCONFIRMED_ORDERS',
    ]);
    expect(p.items[0]?.pushableQuantity).toBe(0);
  });

  it('raises WARN_ZERO_OUT when pushable drops to 0 after a positive last push', () => {
    const p = computeMarketplaceStockPreview({
      connectionId: connId,
      legalEntityId: entityId,
      platform: 'lazada',
      stockWritebackEnabled: true,
      providerEnabled: true,
      listings: [
        baseListing({ onHand: '2', safetyBuffer: 2, lastPushedQuantity: 5 }),
      ],
    });

    expect(p.canQueue).toBe(true);
    expect(p.zeroOutWarningCount).toBe(1);
    expect(p.items[0]?.pushableQuantity).toBe(0);
    expect(p.items[0]?.warnings).toEqual(['WARN_ZERO_OUT']);
  });
});

describe('sandboxMarketplaceStockWriter', () => {
  it('returns deterministic succeeded, failed, and ambiguous outcomes offline', async () => {
    const ok = await sandboxMarketplaceStockWriter.updateStock('secret', {
      platform: 'shopee',
      platformItemId: 'ITEM-1',
      platformSkuId: 'SKU-OK',
      platformWarehouseId: null,
      sellerSku: 'SP-001',
      quantity: 5,
      idempotencyKey: 'k1',
    });
    expect(ok.outcome).toBe('succeeded');

    const fail = await sandboxMarketplaceStockWriter.updateStock('secret', {
      platform: 'shopee',
      platformItemId: 'ITEM-1',
      platformSkuId: 'FAIL_SKU',
      platformWarehouseId: null,
      sellerSku: 'SP-001',
      quantity: 5,
      idempotencyKey: 'k2',
    });
    expect(fail).toEqual({ outcome: 'failed', errorCode: 'SANDBOX_REJECTED' });

    const amb = await sandboxMarketplaceStockWriter.updateStock('secret', {
      platform: 'shopee',
      platformItemId: 'ITEM-1',
      platformSkuId: 'AMBIGUOUS_SKU',
      platformWarehouseId: null,
      sellerSku: 'SP-001',
      quantity: 5,
      idempotencyKey: 'k3',
    });
    expect(amb).toEqual({ outcome: 'ambiguous', errorCode: 'SANDBOX_TIMEOUT' });
  });
});
