// SPDX-License-Identifier: AGPL-3.0-only
// Dormant write-only Lazada stock writer (#7361, Build 14e-2, Refs #2525, #2499; plan docs/plan/stock-marketplace-writeback.md).
// Calls POST https://api.lazada.vn/rest/product/price_quantity/update via hostBoundFetch and signLazadaRequest.
// Separate from the read-only order adapter (marketplace-lazada.ts) so GET-only order readers stay 100% untouched.
import type { MarketplaceStockWriteOutcome, MarketplaceStockWriteRequest, MarketplaceStockWriter } from '@ludy/mod-finance';
import { hostBoundFetch, type Fetch } from './marketplace-adapter-kit.ts';
import { LAZADA_API_HOST, parseLazadaSecret, signLazadaRequest, type LazadaCredential } from './marketplace-lazada.ts';
import {
  executeStockWriteHttp,
  sanitizeStockErrorCode,
  STOCK_WRITE_MAX_QUANTITY,
  STOCK_WRITE_TIMEOUT_MS,
} from './marketplace-stock-http.ts';

const UPDATE_STOCK_PATH = '/product/price_quantity/update';
export const LAZADA_STOCK_MIN_SPACING_MS = 1000;

const POSITIVE_DIGITS_RE = /^[1-9]\d{0,20}$/;

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function hasControlChar(text: string): boolean {
  return [...text].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);
}

export interface LazadaStockWriterOptions {
  readonly fetch?: Fetch;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly timeoutMs?: number;
}

export function createLazadaStockWriter(options: LazadaStockWriterOptions = {}): MarketplaceStockWriter {
  const boundFetch = hostBoundFetch([LAZADA_API_HOST], options.fetch, options.timeoutMs ?? STOCK_WRITE_TIMEOUT_MS);
  const now = options.now ?? (() => new Date());

  return Object.freeze({
    id: 'lazada',
    offline: false,
    minSpacingMs: LAZADA_STOCK_MIN_SPACING_MS,
    async updateStock(credential: string, req: MarketplaceStockWriteRequest): Promise<MarketplaceStockWriteOutcome> {
      if (!Number.isInteger(req.quantity) || req.quantity < 0 || req.quantity > STOCK_WRITE_MAX_QUANTITY) {
        return { outcome: 'failed', errorCode: 'INVALID_QUANTITY' };
      }

      let cred: LazadaCredential;
      try {
        cred = parseLazadaSecret(credential);
      } catch {
        return { outcome: 'failed', errorCode: 'INVALID_CREDENTIALS' };
      }

      const itemId = req.platformItemId.trim();
      if (!POSITIVE_DIGITS_RE.test(itemId)) {
        return { outcome: 'failed', errorCode: 'INVALID_PLATFORM_ITEM_ID' };
      }

      const skuId = req.platformSkuId.trim();
      if (!POSITIVE_DIGITS_RE.test(skuId)) {
        return { outcome: 'failed', errorCode: 'INVALID_PLATFORM_SKU_ID' };
      }

      const sellerSku = req.sellerSku !== null ? req.sellerSku.trim() : null;
      if (sellerSku !== null && (sellerSku.length > 128 || hasControlChar(sellerSku))) {
        return { outcome: 'failed', errorCode: 'INVALID_SELLER_SKU' };
      }

      const sellerSkuTag = sellerSku && sellerSku.length > 0 ? `<SellerSku>${escapeXml(sellerSku)}</SellerSku>` : '';
      const payload = `<Request><Product><Skus><Sku><ItemId>${escapeXml(itemId)}</ItemId><SkuId>${escapeXml(skuId)}</SkuId>${sellerSkuTag}<Quantity>${req.quantity}</Quantity></Sku></Skus></Product></Request>`;

      const http = await executeStockWriteHttp(
        { fetch: boundFetch, now, ...(options.sleep ? { sleep: options.sleep } : {}) },
        () => {
          const timestamp = String(now().getTime());
          const formParams: Record<string, string> = {
            access_token: cred.accessToken,
            payload,
          };
          const allParams: Record<string, string> = {
            app_key: cred.appKey,
            timestamp,
            sign_method: 'sha256',
            ...formParams,
          };
          const sign = signLazadaRequest(cred.appSecret, UPDATE_STOCK_PATH, allParams);
          const urlParams = new URLSearchParams({
            app_key: cred.appKey,
            timestamp,
            sign_method: 'sha256',
            sign,
          });
          return {
            url: `https://${LAZADA_API_HOST}/rest${UPDATE_STOCK_PATH}?${urlParams.toString()}`,
            method: 'POST',
            headers: {
              accept: 'application/json',
              'content-type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams(formParams).toString(),
          };
        },
      );

      if (http.kind === 'ambiguous') {
        return { outcome: 'ambiguous', errorCode: http.errorCode };
      }
      if (http.kind === 'http_error') {
        return { outcome: 'failed', errorCode: `HTTP_${http.status}` };
      }

      const code = typeof http.body.code === 'string' || typeof http.body.code === 'number' ? String(http.body.code).trim() : '';
      const requestIdRaw = typeof http.body.request_id === 'string' ? http.body.request_id.trim() : '';
      const providerRequestId = requestIdRaw.length > 0 ? sanitizeStockErrorCode(requestIdRaw, '') || null : null;

      if (http.ok && code === '') {
        return { outcome: 'ambiguous', errorCode: 'INVALID_RESPONSE' };
      }
      if (http.ok && code === '0') {
        return { outcome: 'succeeded', providerRequestId };
      }

      const errorCode = code !== '' && code !== '0' ? code : `HTTP_${http.status}`;
      return { outcome: 'failed', errorCode: sanitizeStockErrorCode(errorCode, 'LAZADA_ERROR') };
    },
  });
}
