// SPDX-License-Identifier: AGPL-3.0-only
// Dormant write-only Shopee stock writer (#7361, Build 14e-2, Refs #2525, #2499; plan docs/plan/stock-marketplace-writeback.md).
// Calls POST https://partner.shopeemobile.com/api/v2/product/update_stock via hostBoundFetch and signShopeeRequest.
// Separate from the read-only order adapter (marketplace-shopee.ts) so order readers stay 100% untouched.
import type { MarketplaceStockWriteOutcome, MarketplaceStockWriteRequest, MarketplaceStockWriter } from '@ludy/mod-finance';
import { hostBoundFetch, type Fetch } from './marketplace-adapter-kit.ts';
import { parseShopeeSecret, SHOPEE_API_HOST, type ShopeeCredential } from './marketplace-shopee.ts';
import { signShopeeRequest } from './marketplace-shopee-sign.ts';
import {
  executeStockWriteHttp,
  isPlainRecord,
  sanitizeStockErrorCode,
  STOCK_WRITE_MAX_QUANTITY,
  STOCK_WRITE_TIMEOUT_MS,
} from './marketplace-stock-http.ts';

const UPDATE_STOCK_PATH = '/api/v2/product/update_stock';
export const SHOPEE_STOCK_MIN_SPACING_MS = 1000;

const POSITIVE_DIGITS_RE = /^[1-9]\d{0,18}$/;
const NON_NEGATIVE_DIGITS_RE = /^(0|[1-9]\d{0,18})$/;
const SAFE_LOCATION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface ShopeeStockWriterOptions {
  readonly fetch?: Fetch;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly timeoutMs?: number;
}

export function createShopeeStockWriter(options: ShopeeStockWriterOptions = {}): MarketplaceStockWriter {
  const boundFetch = hostBoundFetch([SHOPEE_API_HOST], options.fetch, options.timeoutMs ?? STOCK_WRITE_TIMEOUT_MS);
  const now = options.now ?? (() => new Date());

  return Object.freeze({
    id: 'shopee',
    offline: false,
    minSpacingMs: SHOPEE_STOCK_MIN_SPACING_MS,
    async updateStock(credential: string, req: MarketplaceStockWriteRequest): Promise<MarketplaceStockWriteOutcome> {
      if (!Number.isInteger(req.quantity) || req.quantity < 0 || req.quantity > STOCK_WRITE_MAX_QUANTITY) {
        return { outcome: 'failed', errorCode: 'INVALID_QUANTITY' };
      }

      let cred: ShopeeCredential;
      try {
        cred = parseShopeeSecret(credential);
      } catch {
        return { outcome: 'failed', errorCode: 'INVALID_CREDENTIALS' };
      }

      const itemIdText = req.platformItemId.trim();
      const itemIdNum = Number(itemIdText);
      if (!POSITIVE_DIGITS_RE.test(itemIdText) || !Number.isSafeInteger(itemIdNum)) {
        return { outcome: 'failed', errorCode: 'INVALID_PLATFORM_ITEM_ID' };
      }

      const modelIdText = req.platformSkuId.trim();
      const modelIdNum = Number(modelIdText);
      if (!NON_NEGATIVE_DIGITS_RE.test(modelIdText) || !Number.isSafeInteger(modelIdNum)) {
        return { outcome: 'failed', errorCode: 'INVALID_PLATFORM_SKU_ID' };
      }

      const locationId = req.platformWarehouseId !== null ? req.platformWarehouseId.trim() : null;
      if (locationId !== null && locationId.length > 0 && !SAFE_LOCATION_ID_RE.test(locationId)) {
        return { outcome: 'failed', errorCode: 'INVALID_PLATFORM_WAREHOUSE_ID' };
      }

      const body = JSON.stringify({
        item_id: itemIdNum,
        stock_list: [
          {
            model_id: modelIdNum,
            seller_stock: [
              {
                ...(locationId && locationId.length > 0 ? { location_id: locationId } : {}),
                stock: req.quantity,
              },
            ],
          },
        ],
      });

      const http = await executeStockWriteHttp(
        { fetch: boundFetch, now, ...(options.sleep ? { sleep: options.sleep } : {}) },
        () => {
          const timestamp = Math.floor(now().getTime() / 1000);
          const sign = signShopeeRequest(cred.partnerKey, cred.partnerId, UPDATE_STOCK_PATH, timestamp, {
            accessToken: cred.accessToken,
            shopId: cred.shopId,
          });
          const query = new URLSearchParams({
            partner_id: cred.partnerId,
            timestamp: String(timestamp),
            access_token: cred.accessToken,
            shop_id: cred.shopId,
            sign,
          });
          return {
            url: `https://${SHOPEE_API_HOST}${UPDATE_STOCK_PATH}?${query.toString()}`,
            method: 'POST',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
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

      if (http.body.error !== undefined && http.body.error !== null && typeof http.body.error !== 'string') {
        return { outcome: 'ambiguous', errorCode: 'INVALID_RESPONSE' };
      }

      const errorField = typeof http.body.error === 'string' ? http.body.error.trim() : '';
      const requestIdRaw = typeof http.body.request_id === 'string' ? http.body.request_id.trim() : '';
      const providerRequestId = requestIdRaw.length > 0 ? sanitizeStockErrorCode(requestIdRaw, '') || null : null;

      if (!http.ok) {
        return { outcome: 'failed', errorCode: sanitizeStockErrorCode(errorField || `HTTP_${http.status}`, `HTTP_${http.status}`) };
      }
      if (errorField !== '') {
        return { outcome: 'failed', errorCode: sanitizeStockErrorCode(errorField, 'SHOPEE_ERROR') };
      }

      if (!isPlainRecord(http.body.response)) {
        return { outcome: 'ambiguous', errorCode: 'INVALID_RESPONSE' };
      }
      const responseData = http.body.response;
      if (responseData.failure_list !== undefined && !Array.isArray(responseData.failure_list)) {
        return { outcome: 'ambiguous', errorCode: 'INVALID_RESPONSE' };
      }
      const failureList = Array.isArray(responseData.failure_list) ? responseData.failure_list : [];
      if (failureList.length > 0) {
        const first = failureList[0];
        const reason = isPlainRecord(first) && typeof first.failed_reason === 'string' ? first.failed_reason : '';
        return { outcome: 'failed', errorCode: sanitizeStockErrorCode(reason, 'SHOPEE_UPDATE_FAILED') };
      }

      return { outcome: 'succeeded', providerRequestId };
    },
  });
}
