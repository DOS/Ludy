// SPDX-License-Identifier: AGPL-3.0-only
// Dedicated write-only port for marketplace stock write-back (#7360, Build 14e-1, Refs #2525, #2499).
// Completely separate from the read-only MarketplaceProvider order adapters so GET-only order readers stay untouched.
// Includes the offline `sandbox` stock writer for local development and deterministic DB tests (zero network I/O).
import { createHash } from 'node:crypto';
import type { MarketplacePlatformKey } from './marketplace-provider.ts';

export interface MarketplaceStockWriteRequest {
  readonly platform: MarketplacePlatformKey;
  readonly platformItemId: string;
  readonly platformSkuId: string;
  readonly platformWarehouseId: string | null;
  readonly sellerSku: string | null;
  readonly quantity: number;
  readonly idempotencyKey: string;
}

export type MarketplaceStockWriteOutcome =
  | { readonly outcome: 'succeeded'; readonly providerRequestId: string | null }
  | { readonly outcome: 'failed'; readonly errorCode: string }
  | { readonly outcome: 'ambiguous'; readonly errorCode: string };

export interface MarketplaceStockWriter {
  readonly id: string;
  readonly offline: boolean;
  readonly minSpacingMs: number;
  updateStock(credential: string, req: MarketplaceStockWriteRequest): Promise<MarketplaceStockWriteOutcome>;
}

const sha256Short = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16);

// Offline deterministic sandbox writer: reaches no host, logs no credential, and lets tests exercise
// succeeded, failed (prefix FAIL_), and ambiguous (prefix AMBIGUOUS_) fates cleanly.
export const sandboxMarketplaceStockWriter: MarketplaceStockWriter = Object.freeze({
  id: 'sandbox',
  offline: true,
  minSpacingMs: 0,
  async updateStock(_credential: string, req: MarketplaceStockWriteRequest): Promise<MarketplaceStockWriteOutcome> {
    if (!Number.isInteger(req.quantity) || req.quantity < 0) {
      return { outcome: 'failed', errorCode: 'INVALID_QUANTITY' };
    }
    if (req.platformSkuId.startsWith('FAIL_')) {
      return { outcome: 'failed', errorCode: 'SANDBOX_REJECTED' };
    }
    if (req.platformSkuId.startsWith('AMBIGUOUS_')) {
      return { outcome: 'ambiguous', errorCode: 'SANDBOX_TIMEOUT' };
    }
    return {
      outcome: 'succeeded',
      providerRequestId: `sandbox-${sha256Short(`${req.platform}:${req.platformItemId}:${req.platformSkuId}:${req.idempotencyKey}`)}`,
    };
  },
});
