// SPDX-License-Identifier: AGPL-3.0-only
// Mocked HTTP contract tests for dormant marketplace stock writers (Shopee, TikTok Shop, Lazada),
// shared HTTP/429 backoff helper, dormant kernel wiring, and batch continuation (#7361, Build 14e-2, Refs #2525, #2499).
import { describe, expect, it } from 'vitest';
import type { CredentialBroker, Runtime } from '@ludy/kernel-runtime';
import { sandboxMarketplaceStockWriter, type MarketplaceStockWriteRequest } from '@ludy/mod-finance';
import type { Fetch } from '../src/marketplace-adapter-kit.ts';
import { marketplaceStockWritersOf } from '../src/kernel.ts';
import { createLazadaStockWriter, LAZADA_STOCK_MIN_SPACING_MS } from '../src/marketplace-lazada-stock.ts';
import { signLazadaRequest } from '../src/marketplace-lazada.ts';
import { partnerConnectSecret } from '../src/marketplace-partner-app.ts';
import { createShopeeStockWriter, SHOPEE_STOCK_MIN_SPACING_MS } from '../src/marketplace-shopee-stock.ts';
import { signShopeeRequest } from '../src/marketplace-shopee-sign.ts';
import { parseRetryAfterMs, sanitizeStockErrorCode, STOCK_WRITE_MAX_RETRY_AFTER_MS } from '../src/marketplace-stock-http.ts';
import { runMarketplaceStockPush } from '../src/marketplace-stock-push-job.ts';
import { createTiktokStockWriter, TIKTOK_STOCK_MIN_SPACING_MS } from '../src/marketplace-tiktok-stock.ts';
import { signTiktokRequest } from '../src/marketplace-tiktok-sign.ts';

const FIXED_NOW = new Date('2026-12-08T12:00:00.000Z');
const FIXED_TS_S = Math.floor(FIXED_NOW.getTime() / 1000);
const FIXED_TS_MS = FIXED_NOW.getTime();

const SHOPEE_CRED = JSON.stringify({
  partnerId: '1002345',
  partnerKey: 'shopee_partner_secret_key',
  shopId: '987654321',
  accessToken: 'shopee_access_tok_123',
});

const TIKTOK_CRED = JSON.stringify({
  appKey: 'tt_app_key_1',
  appSecret: 'tt_app_secret_1',
  accessToken: 'tt_access_tok_123',
  shopCipher: 'TTP_VN_CIPHER_01',
  shopId: '749000111222',
});

const LAZADA_CRED = JSON.stringify({
  appKey: '123456',
  appSecret: 'lazada_app_secret_1',
  accessToken: 'lazada_access_tok_123',
});

const jsonResponse = (body: unknown, status = 200, headers?: Record<string, string>): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

const baseRequest = (overrides: Partial<MarketplaceStockWriteRequest> = {}): MarketplaceStockWriteRequest => ({
  platform: 'shopee',
  platformItemId: '123456789',
  platformSkuId: '456789',
  platformWarehouseId: 'VN_WH_01',
  sellerSku: 'SKU-001',
  quantity: 18,
  idempotencyKey: 'batch-1:item-1',
  ...overrides,
});

describe('marketplace stock HTTP helpers (#7361)', () => {
  it('sanitizes error codes to <= 128 safe characters without leaking free text', () => {
    expect(sanitizeStockErrorCode('error_param', 'FALLBACK')).toBe('error_param');
    expect(sanitizeStockErrorCode('invalid token: secret=abc123\nline2', 'FALLBACK')).toBe('invalid_token:_secret_abc123_line2');
    expect(sanitizeStockErrorCode('   ', 'FALLBACK')).toBe('FALLBACK');
    const longCode = 'A'.repeat(200);
    expect(sanitizeStockErrorCode(longCode, 'FALLBACK')).toHaveLength(128);
  });

  it('parses Retry-After delta-seconds and HTTP-date clamped to <= 15s', () => {
    const nowMs = Date.parse('2026-12-08T12:00:00.000Z');
    expect(parseRetryAfterMs('3', nowMs)).toBe(3000);
    expect(parseRetryAfterMs('120', nowMs)).toBe(STOCK_WRITE_MAX_RETRY_AFTER_MS);
    expect(parseRetryAfterMs('Tue, 08 Dec 2026 12:00:05 GMT', nowMs)).toBe(5000);
    expect(parseRetryAfterMs('Tue, 08 Dec 2026 12:05:00 GMT', nowMs)).toBe(STOCK_WRITE_MAX_RETRY_AFTER_MS);
    expect(parseRetryAfterMs('not-a-date', nowMs)).toBeNull();
    expect(parseRetryAfterMs(null, nowMs)).toBeNull();
  });
});

describe('Shopee stock writer (#7361)', () => {
  it('signs POST /api/v2/product/update_stock, targets partner.shopeemobile.com with redirect=manual, and returns succeeded', async () => {
    let seenUrl = '';
    let seenInit: RequestInit | undefined;
    const mockFetch: Fetch = async (input, init) => {
      seenUrl = input;
      seenInit = init;
      return jsonResponse({ error: '', message: '', request_id: 'sp-req-001', response: { success_list: [{ model_id: 456789 }], failure_list: [] } });
    };

    const writer = createShopeeStockWriter({ fetch: mockFetch, now: () => FIXED_NOW, sleep: async () => undefined });
    expect(writer.id).toBe('shopee');
    expect(writer.offline).toBe(false);
    expect(writer.minSpacingMs).toBe(SHOPEE_STOCK_MIN_SPACING_MS);
    expect(writer.minSpacingMs).toBe(1000);

    const result = await writer.updateStock(SHOPEE_CRED, baseRequest({ platform: 'shopee' }));
    expect(result).toEqual({ outcome: 'succeeded', providerRequestId: 'sp-req-001' });

    const parsed = new URL(seenUrl);
    expect(parsed.protocol).toBe('https:');
    expect(parsed.hostname).toBe('partner.shopeemobile.com');
    expect(parsed.pathname).toBe('/api/v2/product/update_stock');
    expect(seenInit?.method).toBe('POST');
    expect(seenInit?.redirect).toBe('manual');

    const expectedSign = signShopeeRequest('shopee_partner_secret_key', '1002345', '/api/v2/product/update_stock', FIXED_TS_S, {
      accessToken: 'shopee_access_tok_123',
      shopId: '987654321',
    });
    expect(parsed.searchParams.get('sign')).toBe(expectedSign);
    expect(parsed.searchParams.get('partner_id')).toBe('1002345');
    expect(parsed.searchParams.get('shop_id')).toBe('987654321');
    expect(parsed.searchParams.get('timestamp')).toBe(String(FIXED_TS_S));

    const sentBody = JSON.parse(String(seenInit?.body));
    expect(sentBody).toEqual({
      item_id: 123456789,
      stock_list: [{ model_id: 456789, seller_stock: [{ location_id: 'VN_WH_01', stock: 18 }] }],
    });
  });

  it('classifies Shopee business errors, failure_list, and clean 4xx as failed', async () => {
    const writerErr = createShopeeStockWriter({
      fetch: async () => jsonResponse({ error: 'error_param', message: 'bad model', request_id: 'r1' }),
      now: () => FIXED_NOW,
    });
    expect(await writerErr.updateStock(SHOPEE_CRED, baseRequest())).toEqual({ outcome: 'failed', errorCode: 'error_param' });

    const writerFailList = createShopeeStockWriter({
      fetch: async () => jsonResponse({ error: '', request_id: 'r2', response: { failure_list: [{ model_id: 456789, failed_reason: 'model_not_found' }] } }),
      now: () => FIXED_NOW,
    });
    expect(await writerFailList.updateStock(SHOPEE_CRED, baseRequest())).toEqual({ outcome: 'failed', errorCode: 'model_not_found' });

    const writer400 = createShopeeStockWriter({
      fetch: async () => new Response('Bad Request', { status: 400 }),
      now: () => FIXED_NOW,
    });
    expect(await writer400.updateStock(SHOPEE_CRED, baseRequest())).toEqual({ outcome: 'failed', errorCode: 'HTTP_400' });
  });

  it('classifies redirect, 5xx, timeout, network error, and malformed 2xx JSON as ambiguous with zero blind retries', async () => {
    let calls = 0;
    const redirectWriter = createShopeeStockWriter({
      fetch: async () => {
        calls += 1;
        return new Response(null, { status: 302, headers: { location: 'https://evil.example/' } });
      },
      now: () => FIXED_NOW,
    });
    expect(await redirectWriter.updateStock(SHOPEE_CRED, baseRequest())).toEqual({ outcome: 'ambiguous', errorCode: 'REDIRECT_REFUSED' });
    expect(calls).toBe(1);

    calls = 0;
    const serverErrWriter = createShopeeStockWriter({
      fetch: async () => {
        calls += 1;
        return new Response('upstream error', { status: 503 });
      },
      now: () => FIXED_NOW,
    });
    expect(await serverErrWriter.updateStock(SHOPEE_CRED, baseRequest())).toEqual({ outcome: 'ambiguous', errorCode: 'HTTP_503' });
    expect(calls).toBe(1);

    calls = 0;
    const timeoutWriter = createShopeeStockWriter({
      fetch: async () => {
        calls += 1;
        const err = new Error('aborted');
        err.name = 'TimeoutError';
        throw err;
      },
      now: () => FIXED_NOW,
    });
    expect(await timeoutWriter.updateStock(SHOPEE_CRED, baseRequest())).toEqual({ outcome: 'ambiguous', errorCode: 'TIMEOUT' });
    expect(calls).toBe(1);

    calls = 0;
    const badJsonWriter = createShopeeStockWriter({
      fetch: async () => {
        calls += 1;
        return new Response('{"truncated":', { status: 200 });
      },
      now: () => FIXED_NOW,
    });
    expect(await badJsonWriter.updateStock(SHOPEE_CRED, baseRequest())).toEqual({ outcome: 'ambiguous', errorCode: 'INVALID_RESPONSE' });
    expect(calls).toBe(1);

    // Malformed 2xx JSON objects (missing response wrapper or non-string error) must fail closed as ambiguous.
    const empty200Writer = createShopeeStockWriter({
      fetch: async () => jsonResponse({}, 200),
      now: () => FIXED_NOW,
    });
    expect(await empty200Writer.updateStock(SHOPEE_CRED, baseRequest())).toEqual({ outcome: 'ambiguous', errorCode: 'INVALID_RESPONSE' });

    const nonStringErrWriter = createShopeeStockWriter({
      fetch: async () => jsonResponse({ error: 1001, response: { failure_list: [] } }, 200),
      now: () => FIXED_NOW,
    });
    expect(await nonStringErrWriter.updateStock(SHOPEE_CRED, baseRequest())).toEqual({ outcome: 'ambiguous', errorCode: 'INVALID_RESPONSE' });
  });

  it('retries HTTP 429 honoring Retry-After and recomputing timestamp/signature, then returns ambiguous when exhausted', async () => {
    const sleeps: number[] = [];
    const timestamps: string[] = [];
    let currentMs = FIXED_TS_MS;
    let attempt = 0;
    const writer = createShopeeStockWriter({
      fetch: async (url) => {
        attempt += 1;
        timestamps.push(new URL(url).searchParams.get('timestamp') ?? '');
        if (attempt === 1) return new Response('rate limited', { status: 429, headers: { 'retry-after': '2' } });
        return jsonResponse({ error: '', request_id: 'sp-retry-ok', response: { failure_list: [] } });
      },
      now: () => new Date(currentMs),
      sleep: async (ms) => {
        sleeps.push(ms);
        currentMs += ms;
      },
    });
    expect(await writer.updateStock(SHOPEE_CRED, baseRequest())).toEqual({ outcome: 'succeeded', providerRequestId: 'sp-retry-ok' });
    expect(sleeps).toEqual([2000]);
    expect(timestamps).toEqual([String(FIXED_TS_S), String(FIXED_TS_S + 2)]);

    const exhaustedSleeps: number[] = [];
    let exhaustedCalls = 0;
    const exhaustedWriter = createShopeeStockWriter({
      fetch: async () => {
        exhaustedCalls += 1;
        return new Response('rate limited', { status: 429, headers: { 'retry-after': '999' } });
      },
      now: () => FIXED_NOW,
      sleep: async (ms) => {
        exhaustedSleeps.push(ms);
      },
    });
    expect(await exhaustedWriter.updateStock(SHOPEE_CRED, baseRequest())).toEqual({ outcome: 'ambiguous', errorCode: 'HTTP_429_EXHAUSTED' });
    expect(exhaustedCalls).toBe(3);
    expect(exhaustedSleeps).toEqual([STOCK_WRITE_MAX_RETRY_AFTER_MS, STOCK_WRITE_MAX_RETRY_AFTER_MS]);
  });
});

describe('TikTok Shop stock writer (#7361)', () => {
  it('signs POST /product/202309/products/{id}/inventory/update, sends x-tts-access-token header, and returns succeeded', async () => {
    let seenUrl = '';
    let seenInit: RequestInit | undefined;
    const mockFetch: Fetch = async (input, init) => {
      seenUrl = input;
      seenInit = init;
      return jsonResponse({ code: 0, message: 'Success', request_id: 'tt-req-001', data: {} });
    };

    const writer = createTiktokStockWriter({ fetch: mockFetch, now: () => FIXED_NOW, sleep: async () => undefined });
    expect(writer.id).toBe('tiktok_shop');
    expect(writer.offline).toBe(false);
    expect(writer.minSpacingMs).toBe(TIKTOK_STOCK_MIN_SPACING_MS);
    expect(writer.minSpacingMs).toBe(350);

    const req = baseRequest({
      platform: 'tiktok_shop',
      platformItemId: '17294000123456',
      platformSkuId: '17294000999888',
      platformWarehouseId: '7300112233',
      quantity: 42,
    });
    const result = await writer.updateStock(TIKTOK_CRED, req);
    expect(result).toEqual({ outcome: 'succeeded', providerRequestId: 'tt-req-001' });

    const parsed = new URL(seenUrl);
    expect(parsed.protocol).toBe('https:');
    expect(parsed.hostname).toBe('open-api.tiktokglobalshop.com');
    const expectedPath = '/product/202309/products/17294000123456/inventory/update';
    expect(parsed.pathname).toBe(expectedPath);
    expect(seenInit?.method).toBe('POST');
    expect(seenInit?.redirect).toBe('manual');

    const headers = seenInit?.headers as Record<string, string>;
    expect(headers['x-tts-access-token']).toBe('tt_access_tok_123');
    expect(parsed.searchParams.has('access_token')).toBe(false);

    const bodyStr = String(seenInit?.body);
    expect(JSON.parse(bodyStr)).toEqual({
      skus: [{ id: '17294000999888', inventory: [{ warehouse_id: '7300112233', quantity: 42 }] }],
    });

    const expectedSign = signTiktokRequest(
      'tt_app_secret_1',
      expectedPath,
      { app_key: 'tt_app_key_1', shop_cipher: 'TTP_VN_CIPHER_01', timestamp: String(FIXED_TS_S) },
      bodyStr,
    );
    expect(parsed.searchParams.get('sign')).toBe(expectedSign);
  });

  it('rejects path-injection platformItemId values with ZERO fetch calls', async () => {
    let calls = 0;
    const writer = createTiktokStockWriter({
      fetch: async () => {
        calls += 1;
        return jsonResponse({ code: 0 });
      },
      now: () => FIXED_NOW,
    });

    for (const badId of ['../other', '123/456', '123?foo=bar', '123#frag', '123 456', '123%2F456', '..']) {
      const outcome = await writer.updateStock(TIKTOK_CRED, baseRequest({ platform: 'tiktok_shop', platformItemId: badId }));
      expect(outcome, badId).toEqual({ outcome: 'failed', errorCode: 'INVALID_PLATFORM_ITEM_ID' });
    }
    expect(calls).toBe(0);
  });

  it('classifies non-zero TikTok business code as failed and network error as ambiguous', async () => {
    const bizWriter = createTiktokStockWriter({
      fetch: async () => jsonResponse({ code: 12052001, message: 'inventory locked', request_id: 'tt-err-1' }),
      now: () => FIXED_NOW,
    });
    expect(await bizWriter.updateStock(TIKTOK_CRED, baseRequest({ platform: 'tiktok_shop' }))).toEqual({
      outcome: 'failed',
      errorCode: 'TIKTOK_12052001',
    });

    const netWriter = createTiktokStockWriter({
      fetch: async () => {
        throw new Error('ECONNRESET');
      },
      now: () => FIXED_NOW,
    });
    expect(await netWriter.updateStock(TIKTOK_CRED, baseRequest({ platform: 'tiktok_shop' }))).toEqual({
      outcome: 'ambiguous',
      errorCode: 'NETWORK_ERROR',
    });

    const empty200Writer = createTiktokStockWriter({
      fetch: async () => jsonResponse({}, 200),
      now: () => FIXED_NOW,
    });
    expect(await empty200Writer.updateStock(TIKTOK_CRED, baseRequest({ platform: 'tiktok_shop' }))).toEqual({
      outcome: 'ambiguous',
      errorCode: 'INVALID_RESPONSE',
    });
  });
});

describe('Lazada stock writer (#7361)', () => {
  it('signs POST /rest/product/price_quantity/update with XML payload, keeps access_token in form body, and returns succeeded', async () => {
    let seenUrl = '';
    let seenInit: RequestInit | undefined;
    const mockFetch: Fetch = async (input, init) => {
      seenUrl = input;
      seenInit = init;
      return jsonResponse({ code: '0', request_id: 'lz-req-001', data: {} });
    };

    const writer = createLazadaStockWriter({ fetch: mockFetch, now: () => FIXED_NOW, sleep: async () => undefined });
    expect(writer.id).toBe('lazada');
    expect(writer.offline).toBe(false);
    expect(writer.minSpacingMs).toBe(LAZADA_STOCK_MIN_SPACING_MS);
    expect(writer.minSpacingMs).toBe(1000);

    const req = baseRequest({
      platform: 'lazada',
      platformItemId: '2456789012',
      platformSkuId: '9988776655',
      sellerSku: 'SKU&<A>',
      quantity: 7,
    });
    const result = await writer.updateStock(LAZADA_CRED, req);
    expect(result).toEqual({ outcome: 'succeeded', providerRequestId: 'lz-req-001' });

    const parsed = new URL(seenUrl);
    expect(parsed.protocol).toBe('https:');
    expect(parsed.hostname).toBe('api.lazada.vn');
    expect(parsed.pathname).toBe('/rest/product/price_quantity/update');
    expect(parsed.searchParams.has('access_token')).toBe(false);
    expect(seenInit?.method).toBe('POST');
    expect(seenInit?.redirect).toBe('manual');

    const form = new URLSearchParams(String(seenInit?.body));
    expect(form.get('access_token')).toBe('lazada_access_tok_123');
    const payload = form.get('payload') ?? '';
    expect(payload).toBe(
      '<Request><Product><Skus><Sku><ItemId>2456789012</ItemId><SkuId>9988776655</SkuId><SellerSku>SKU&amp;&lt;A&gt;</SellerSku><Quantity>7</Quantity></Sku></Skus></Product></Request>',
    );

    const expectedSign = signLazadaRequest('lazada_app_secret_1', '/product/price_quantity/update', {
      app_key: '123456',
      timestamp: String(FIXED_TS_MS),
      sign_method: 'sha256',
      access_token: 'lazada_access_tok_123',
      payload,
    });
    expect(parsed.searchParams.get('sign')).toBe(expectedSign);
  });

  it('classifies Lazada business error as failed and 502 as ambiguous', async () => {
    const bizWriter = createLazadaStockWriter({
      fetch: async () => jsonResponse({ code: 'E501', message: 'SKU not found', request_id: 'lz-err-1' }),
      now: () => FIXED_NOW,
    });
    expect(await bizWriter.updateStock(LAZADA_CRED, baseRequest({ platform: 'lazada' }))).toEqual({
      outcome: 'failed',
      errorCode: 'E501',
    });

    const errWriter = createLazadaStockWriter({
      fetch: async () => new Response('bad gateway', { status: 502 }),
      now: () => FIXED_NOW,
    });
    expect(await errWriter.updateStock(LAZADA_CRED, baseRequest({ platform: 'lazada' }))).toEqual({
      outcome: 'ambiguous',
      errorCode: 'HTTP_502',
    });

    const empty200Writer = createLazadaStockWriter({
      fetch: async () => jsonResponse({}, 200),
      now: () => FIXED_NOW,
    });
    expect(await empty200Writer.updateStock(LAZADA_CRED, baseRequest({ platform: 'lazada' }))).toEqual({
      outcome: 'ambiguous',
      errorCode: 'INVALID_RESPONSE',
    });
  });
});

describe('dormant kernel wiring and batch continuation (#7361)', () => {
  it('keeps real writers completely dormant by default and requires partner credentials even when listed', () => {
    expect(Object.keys(marketplaceStockWritersOf({}))).toEqual([]);
    expect(Object.keys(marketplaceStockWritersOf({ MARKETPLACE_STOCK_WRITEBACK_PROVIDERS: '' }))).toEqual([]);

    // Listed without partner credentials (or TikTok missing MARKETPLACE_TIKTOK_SERVICE_ID) -> none register.
    expect(
      Object.keys(
        marketplaceStockWritersOf({
          MARKETPLACE_STOCK_WRITEBACK_PROVIDERS: 'shopee,tiktok_shop,lazada',
          MARKETPLACE_TIKTOK_APP_KEY: 'tt_key',
          MARKETPLACE_TIKTOK_APP_SECRET: 'tt_secret',
        }),
      ),
    ).toEqual([]);

    // Listed with partner credentials -> all 3 register with expected spacing & offline=false.
    const writers = marketplaceStockWritersOf({
      MARKETPLACE_STOCK_WRITEBACK_PROVIDERS: 'sandbox,shopee,tiktok_shop,lazada',
      MARKETPLACE_SHOPEE_PARTNER_ID: '1002345',
      MARKETPLACE_SHOPEE_PARTNER_KEY: 'sp_key',
      MARKETPLACE_TIKTOK_APP_KEY: 'tt_key',
      MARKETPLACE_TIKTOK_APP_SECRET: 'tt_secret',
      MARKETPLACE_TIKTOK_SERVICE_ID: 'tt_svc',
      MARKETPLACE_LAZADA_APP_KEY: 'lz_key',
      MARKETPLACE_LAZADA_APP_SECRET: 'lz_secret',
    });
    expect(Object.keys(writers).sort()).toEqual(['lazada', 'sandbox', 'shopee', 'tiktok_shop']);
    expect(writers.shopee?.offline).toBe(false);
    expect(writers.shopee?.minSpacingMs).toBe(1000);
    expect(writers.tiktok_shop?.offline).toBe(false);
    expect(writers.tiktok_shop?.minSpacingMs).toBe(350);
    expect(writers.lazada?.offline).toBe(false);
    expect(writers.lazada?.minSpacingMs).toBe(1000);
  });

  it('rejects mismatched partner app secret cleanly before calling the platform', async () => {
    const writers = marketplaceStockWritersOf({
      MARKETPLACE_STOCK_WRITEBACK_PROVIDERS: 'shopee',
      MARKETPLACE_SHOPEE_PARTNER_ID: '1002345',
      MARKETPLACE_SHOPEE_PARTNER_KEY: 'sp_key',
    });
    const wrongAppSecret = partnerConnectSecret({ publicField: 'partnerId', publicId: '9999999' });
    const outcome = await writers.shopee!.updateStock(wrongAppSecret, baseRequest({ platform: 'shopee' }));
    expect(outcome).toEqual({ outcome: 'failed', errorCode: 'APP_CHANGED' });
  });

  it('signals hasMore=true when runMarketplaceStockPush hits maxItemsPerRun without stopping', async () => {
    let begunCount = 0;
    const recorded: Array<{ pushItemId: string; outcome: string }> = [];
    const runtime = {
      async execute(command: string, input: Record<string, unknown>) {
        if (command === 'finance.marketplace_stock.push_begin') {
          begunCount += 1;
          return {
            action: 'send',
            pushItemId: `item-${begunCount}`,
            callKey: `call-${begunCount}`,
            channelConnectionId: 'conn-1',
            provider: 'marketplace_sandbox',
            platform: 'shopee',
            platformItemId: '1001',
            platformSkuId: `SKU-${begunCount}`,
            platformWarehouseId: null,
            sellerSku: null,
            quantity: 5,
          };
        }
        if (command === 'finance.marketplace_stock.push_record') {
          recorded.push({ pushItemId: String(input.pushItemId), outcome: String(input.outcome) });
          return { ok: true };
        }
        throw new Error(`unexpected command: ${command}`);
      },
      async query(query: string) {
        if (query === 'kernel.channel.credential') {
          return {
            provider: 'marketplace_sandbox',
            externalAccountId: 'shop-1',
            keyId: 'k1',
            envelope: Buffer.from('sealed').toString('base64'),
          };
        }
        throw new Error(`unexpected query: ${query}`);
      },
    } as unknown as Runtime;

    const broker = {
      open: () => '{}',
    } as unknown as CredentialBroker;

    const outcome = await runMarketplaceStockPush(
      {
        runtime,
        broker,
        writers: { sandbox: sandboxMarketplaceStockWriter },
        maxItemsPerRun: 2,
      },
      { orgId: 'org-1', connectionId: 'mc-1', batchId: 'batch-1', round: 1 },
    );

    expect(outcome).toEqual({
      processed: 2,
      succeeded: 2,
      failed: 0,
      ambiguous: 0,
      stoppedReason: null,
      hasMore: true,
    });
    expect(recorded).toHaveLength(2);
  });
});
