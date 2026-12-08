// SPDX-License-Identifier: AGPL-3.0-only
// Dormant write-only TikTok Shop stock writer (#7361, Build 14e-2, Refs #2525, #2499; plan docs/plan/stock-marketplace-writeback.md).
// Calls POST https://open-api.tiktokglobalshop.com/product/202309/products/{product_id}/inventory/update via hostBoundFetch and signTiktokRequest.
// Separate from the read-only order adapter (marketplace-tiktok.ts) so order readers stay 100% untouched.
import type { MarketplaceStockWriteOutcome, MarketplaceStockWriteRequest, MarketplaceStockWriter } from '@ludy/mod-finance';
import { hostBoundFetch, type Fetch } from './marketplace-adapter-kit.ts';
import { parseTiktokSecret, TIKTOK_API_HOST, type TiktokCredential } from './marketplace-tiktok.ts';
import { signTiktokRequest } from './marketplace-tiktok-sign.ts';
import {
  executeStockWriteHttp,
  sanitizeStockErrorCode,
  STOCK_WRITE_MAX_QUANTITY,
  STOCK_WRITE_TIMEOUT_MS,
} from './marketplace-stock-http.ts';

export const TIKTOK_STOCK_MIN_SPACING_MS = 350;

// Strict path-safe identifier: alphanumeric, dash, and underscore only (rejects '/', '..', '?', '#', '%', whitespace).
const SAFE_PATH_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface TiktokStockWriterOptions {
  readonly fetch?: Fetch;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly timeoutMs?: number;
}

export function createTiktokStockWriter(options: TiktokStockWriterOptions = {}): MarketplaceStockWriter {
  const boundFetch = hostBoundFetch([TIKTOK_API_HOST], options.fetch, options.timeoutMs ?? STOCK_WRITE_TIMEOUT_MS);
  const now = options.now ?? (() => new Date());

  return Object.freeze({
    id: 'tiktok_shop',
    offline: false,
    minSpacingMs: TIKTOK_STOCK_MIN_SPACING_MS,
    async updateStock(credential: string, req: MarketplaceStockWriteRequest): Promise<MarketplaceStockWriteOutcome> {
      if (!Number.isInteger(req.quantity) || req.quantity < 0 || req.quantity > STOCK_WRITE_MAX_QUANTITY) {
        return { outcome: 'failed', errorCode: 'INVALID_QUANTITY' };
      }

      let cred: TiktokCredential;
      try {
        cred = parseTiktokSecret(credential);
      } catch {
        return { outcome: 'failed', errorCode: 'INVALID_CREDENTIALS' };
      }

      if (!cred.shopCipher) {
        return { outcome: 'failed', errorCode: 'MISSING_SHOP_CIPHER' };
      }

      if (!SAFE_PATH_ID_RE.test(req.platformItemId)) {
        return { outcome: 'failed', errorCode: 'INVALID_PLATFORM_ITEM_ID' };
      }

      if (!SAFE_PATH_ID_RE.test(req.platformSkuId)) {
        return { outcome: 'failed', errorCode: 'INVALID_PLATFORM_SKU_ID' };
      }

      const warehouseId = req.platformWarehouseId !== null ? req.platformWarehouseId.trim() : null;
      if (warehouseId !== null && warehouseId.length > 0 && !SAFE_PATH_ID_RE.test(warehouseId)) {
        return { outcome: 'failed', errorCode: 'INVALID_PLATFORM_WAREHOUSE_ID' };
      }

      const path = `/product/202309/products/${encodeURIComponent(req.platformItemId)}/inventory/update`;
      const body = JSON.stringify({
        skus: [
          {
            id: req.platformSkuId,
            inventory: [
              {
                ...(warehouseId && warehouseId.length > 0 ? { warehouse_id: warehouseId } : {}),
                quantity: req.quantity,
              },
            ],
          },
        ],
      });

      const shopCipher = cred.shopCipher;
      const http = await executeStockWriteHttp(
        { fetch: boundFetch, now, ...(options.sleep ? { sleep: options.sleep } : {}) },
        () => {
          const timestamp = String(Math.floor(now().getTime() / 1000));
          const queryParams: Record<string, string> = {
            app_key: cred.appKey,
            shop_cipher: shopCipher,
            timestamp,
          };
          const sign = signTiktokRequest(cred.appSecret, path, queryParams, body);
          const query = new URLSearchParams({ ...queryParams, sign });
          return {
            url: `https://${TIKTOK_API_HOST}${path}?${query.toString()}`,
            method: 'POST',
            headers: {
              accept: 'application/json',
              'content-type': 'application/json',
              'x-tts-access-token': cred.accessToken,
            },
            body,
          };
        },
      );

      if (http.kind === 'ambiguous') {
        return { outcome: 'ambiguous', errorCode: http.errorCode };
      }
      if (http.kind === 'http_error') {
        return { outcome: 'failed', errorCode: `HTTP_${http.status}` };
      }

      const code = typeof http.body.code === 'number' || typeof http.body.code === 'string' ? String(http.body.code).trim() : '';
      const requestIdRaw = typeof http.body.request_id === 'string' ? http.body.request_id.trim() : '';
      const providerRequestId = requestIdRaw.length > 0 ? sanitizeStockErrorCode(requestIdRaw, '') || null : null;

      if (http.ok && code === '') {
        return { outcome: 'ambiguous', errorCode: 'INVALID_RESPONSE' };
      }
      if (http.ok && code === '0') {
        return { outcome: 'succeeded', providerRequestId };
      }

      const errorCode = code !== '' && code !== '0' ? `TIKTOK_${code}` : `HTTP_${http.status}`;
      return { outcome: 'failed', errorCode: sanitizeStockErrorCode(errorCode, 'TIKTOK_ERROR') };
    },
  });
}
