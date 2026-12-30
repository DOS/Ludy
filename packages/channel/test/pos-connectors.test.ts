// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for read-only SSRF-safe Vietnamese SME POS Open API connectors
// (KiotViet, Sapo, Haravan; Wave 39-5, Refs #13903).
import { describe, expect, it } from 'vitest';
import {
  assertAllowedPosApiUrl,
  assertReadOnlyPosMethod,
  createPosApiConnector,
  expandNumericLexeme,
  finalizePosSyncResult,
  formatExactDecimal2,
  isCodPaymentLabel,
  normalizePosDateToUtc7,
  normalizeSapoStoreDomain,
  parseExactDecimal,
  parsePosResponseJson,
  PosConnectorError,
  scrubPosErrorMessage,
  validatePosCredentials,
} from '../src/pos/index.ts';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function chunkedResponse(chunks: string[], status = 200, headers: Record<string, string> = {}): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, { status, headers });
}

describe('POS SSRF & URL pinning', () => {
  it('allows pinned HTTPS hosts for KiotViet, Sapo, and Haravan', () => {
    expect(assertAllowedPosApiUrl('kiotviet', 'https://public.kiotapi.com/invoices').hostname).toBe('public.kiotapi.com');
    expect(assertAllowedPosApiUrl('kiotviet', 'https://id.kiotviet.vn/connect/token', { purpose: 'oauth' }).hostname).toBe('id.kiotviet.vn');
    expect(assertAllowedPosApiUrl('sapo', 'https://my-shop-01.mysapo.net/admin/orders.json', { expectedSapoDomain: 'my-shop-01.mysapo.net' }).hostname).toBe('my-shop-01.mysapo.net');
    expect(assertAllowedPosApiUrl('haravan', 'https://apis.haravan.com/com/orders.json').hostname).toBe('apis.haravan.com');
  });

  it('rejects HTTP, non-443 ports, embedded creds, localhost, IPv4/IPv6 literals, and trailing dots', () => {
    const blocked: Array<[Parameters<typeof assertAllowedPosApiUrl>[0], string, Parameters<typeof assertAllowedPosApiUrl>[2] | undefined]> = [
      ['kiotviet', 'http://public.kiotapi.com/invoices', undefined],
      ['kiotviet', 'https://public.kiotapi.com:8443/invoices', undefined],
      ['kiotviet', 'https://user:pass@public.kiotapi.com/invoices', undefined],
      ['kiotviet', 'https://localhost/invoices', undefined],
      ['kiotviet', 'https://127.0.0.1/invoices', undefined],
      ['kiotviet', 'https://169.254.169.254/latest/meta-data/', undefined],
      ['kiotviet', 'https://[::1]/invoices', undefined],
      ['kiotviet', 'https://public.kiotapi.com./invoices', undefined],
      ['kiotviet', 'https://evil.com/invoices', undefined],
      ['kiotviet', 'https://public.kiotapi.com/connect/token', { purpose: 'oauth' }],
      ['haravan', 'https://apis.haravan.com.evil.com/com/orders.json', undefined],
      ['haravan', 'https://evil.com/com/orders.json', undefined],
      ['sapo', 'https://evilmysapo.net/admin/orders.json', undefined],
      ['sapo', 'https://a.b.mysapo.net/admin/orders.json', undefined],
      ['sapo', 'https://127.0.0.1.mysapo.net/admin/orders.json', undefined],
      ['sapo', 'https://mysapo.net.evil.com/admin/orders.json', undefined],
      ['sapo', 'https://other.mysapo.net/admin/orders.json', { expectedSapoDomain: 'mine.mysapo.net' }],
      ['sapo', 'https://mine.mysapo.net/admin/orders.json', { purpose: 'oauth' }],
    ];
    for (const [platform, url, opts] of blocked) {
      expect(() => assertAllowedPosApiUrl(platform, url, opts), `${platform} ${url}`).toThrow(PosConnectorError);
    }
  });

  it('rejects path traversal, encoded dots, backslashes, and control characters', () => {
    for (const bad of [
      'https://apis.haravan.com/com/../secret',
      'https://apis.haravan.com/com/%2e%2e/secret',
      'https://apis.haravan.com/com/%5cadmin',
      'https://apis.haravan.com/com/%252e%252e/secret',
      'https://apis.haravan.com/com/orders\\admin',
      'https://apis.haravan.com/com/%ZZ/orders',
      'https://apis.haravan.com/com/orders\r\nX-Injected: 1',
    ]) {
      expect(() => assertAllowedPosApiUrl('haravan', bad), bad).toThrow(PosConnectorError);
    }
  });

  it('validates Sapo storeDomain strictly and rejects spoofed inputs', () => {
    expect(normalizeSapoStoreDomain('  My-Store-99.MYSAPO.NET ')).toBe('my-store-99.mysapo.net');
    for (const bad of [
      '',
      'https://shop.mysapo.net',
      'shop.mysapo.net/admin',
      'shop.mysapo.net:443',
      'shop.mysapo.net.',
      'a.b.mysapo.net',
      '127.0.0.1.mysapo.net',
      'evilmysapo.net',
      'user' + '@' + 'shop.mysapo.net',
      'shop%2e.mysapo.net',
    ]) {
      expect(() => normalizeSapoStoreDomain(bad), bad).toThrow(PosConnectorError);
    }
  });

  it('rejects KiotViet authTokenUrl with extra path, query, or fragment', () => {
    expect(() =>
      validatePosCredentials({
        platform: 'kiotviet',
        retailer: 'myshop',
        clientId: 'cid',
        clientSecret: 'csec',
        authTokenUrl: 'https://id.kiotviet.vn/connect/token?x=1',
      }),
    ).toThrow(PosConnectorError);
    expect(() =>
      validatePosCredentials({
        platform: 'kiotviet',
        retailer: 'myshop',
        clientId: 'cid',
        clientSecret: 'csec',
        authTokenUrl: 'https://id.kiotviet.vn/other',
      }),
    ).toThrow(PosConnectorError);
  });

  it('enforces read-only GET method and scrubs secrets from error text', () => {
    expect(() => assertReadOnlyPosMethod('GET', 'kiotviet')).not.toThrow();
    for (const verb of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(() => assertReadOnlyPosMethod(verb, 'sapo')).toThrow(PosConnectorError);
    }
    const scrubbed = scrubPosErrorMessage(
      'Failed Bearer supersecret123 Basic abcdef123 client_secret=mysecretvalue token=tok999',
      ['mysecretvalue', 'tok999'],
    );
    expect(scrubbed).not.toContain('supersecret123');
    expect(scrubbed).not.toContain('abcdef123');
    expect(scrubbed).not.toContain('mysecretvalue');
    expect(scrubbed).not.toContain('tok999');
  });
});

describe('POS lossless JSON money parsing & UTC+7 dates', () => {
  it('preserves integers > Number.MAX_SAFE_INTEGER and high-precision decimals', () => {
    const raw = '{"total":1,"data":[{"total":9007199254740993,"discount":100000.555,"price":1.5e6,"priceCodPayment":9007199254740993,"total_outstanding":9007199254740995}]}';
    const parsed = parsePosResponseJson(raw) as { total: unknown; data: Array<Record<string, unknown>> };
    // Root pagination metadata stays numeric while nested monetary total stays exact string.
    expect(parsed.total).toBe(1);
    expect(parsed.data[0]?.total).toBe('9007199254740993');
    expect(parsed.data[0]?.discount).toBe('100000.555');
    expect(parsed.data[0]?.price).toBe('1500000');
    expect(parsed.data[0]?.priceCodPayment).toBe('9007199254740993');
    expect(parsed.data[0]?.total_outstanding).toBe('9007199254740995');
    expect(formatExactDecimal2(parseExactDecimal('9007199254740993', 'total', 'kiotviet'))).toBe('9007199254740993.00');
    expect(formatExactDecimal2(parseExactDecimal('100000.555', 'discount', 'kiotviet'))).toBe('100000.56');
    expect(expandNumericLexeme('1.23e-4')).toBe('0.000123');
    expect(expandNumericLexeme('9.9e25')).toBeNull();
  });

  it('normalizes timestamps to Vietnam UTC+7 business dates', () => {
    expect(normalizePosDateToUtc7('2026-12-30')).toBe('2026-12-30');
    expect(normalizePosDateToUtc7('2026-11-30T18:00:00Z')).toBe('2026-12-01');
    expect(normalizePosDateToUtc7('2026-12-15 23:30:00')).toBe('2026-12-15');
    expect(normalizePosDateToUtc7('2026-02-30')).toBeNull();
  });

  it('recognizes Vietnamese COD labels including parenthesized (COD) and cash-on-delivery phrases', () => {
    expect(isCodPaymentLabel('COD')).toBe(true);
    expect(isCodPaymentLabel('Thanh toán khi giao hàng (COD)')).toBe(true);
    expect(isCodPaymentLabel('Thanh toán khi nhận hàng (COD)')).toBe(true);
    expect(isCodPaymentLabel('Thanh toán khi nhận hàng')).toBe(true);
    expect(isCodPaymentLabel('Thu hộ')).toBe(true);
    expect(isCodPaymentLabel('Cash on Delivery')).toBe(true);
    expect(isCodPaymentLabel('Chuyển khoản ngân hàng')).toBe(false);
    expect(isCodPaymentLabel('DecodePay')).toBe(false);
  });
});

describe('POS connectors runtime guardrails', () => {
  it('KiotViet enforces PublicApi.Access OAuth scope, redirect: error, lossless money, PII stripping, and read-only output', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      calls.push({ url, ...(init ? { init } : {}) });
      if (url === 'https://id.kiotviet.vn/connect/token') {
        expect(init?.redirect).toBe('error');
        expect(String(init?.body)).toContain('scopes=PublicApi.Access');
        return jsonResponse({ access_token: 'kv-tok-secret' });
      }
      expect(init?.method).toBe('GET');
      expect(init?.redirect).toBe('error');
      return jsonResponse(
        '{"total":2,"data":[{"code":"HD001","purchaseDate":"2026-12-05T10:00:00","status":1,"statusValue":"Hoan thanh","subTotal":9007199254740993,"discount":1000,"customerName":"Nguyen Van A","customerPhone":"0901234567","payments":[{"method":"COD"}],"currency":"VND"},{"code":"HD002","purchaseDate":"2026-12-06T10:00:00","status":2,"statusValue":"Da huy","total":50000}]}',
      );
    };
    const connector = createPosApiConnector('kiotviet', { fetchImpl });
    const res = await connector.syncPeriod({
      scope: { orgId: 'org-1', periodYm: '2026-12' },
      credentials: { platform: 'kiotviet', retailer: 'my-shop', clientId: 'cid', clientSecret: 'csec' },
      pageSize: 999,
      maxPages: 1,
    });
    expect(res.provider).toBe('pos_kiotviet');
    expect(res.readOnly).toBe(true);
    expect(res.autoPosted).toBe(false);
    expect(res.orderCount).toBe(1);
    expect(res.skippedOrderCount).toBe(1);
    expect(res.grossRevenue).toBe('9007199254740993.00');
    expect(res.returnsAndDiscounts).toBe('1000.00');
    expect(res.netRevenue).toBe('9007199254739993.00');
    expect(calls[1]?.url).toContain('pageSize=100');
    expect(calls[1]?.url).toContain('includeInvoiceDelivery=true');
    expect(JSON.stringify(res)).not.toContain('Nguyen Van A');
    expect(JSON.stringify(res)).not.toContain('0901234567');
    expect(JSON.stringify(res)).not.toContain('kv-tok-secret');
  });

  it('blocks 3xx redirects, oversized Content-Length, streaming overflow, timeouts, and currency mismatches', async () => {
    const redirectConnector = createPosApiConnector('haravan', {
      fetchImpl: async () => jsonResponse({}, 302, { location: 'https://evil.example/steal' }),
    });
    await expect(
      redirectConnector.syncPeriod({
        scope: { orgId: 'org-1', periodYm: '2026-12' },
        credentials: { platform: 'haravan', accessToken: 'tok-1' },
      }),
    ).rejects.toMatchObject({ code: 'POS_REDIRECT_BLOCKED' });

    const headerTooLarge = createPosApiConnector('haravan', {
      maxResponseBytes: 1024,
      fetchImpl: async () => jsonResponse('{"orders":[]}', 200, { 'content-length': '2048' }),
    });
    await expect(
      headerTooLarge.syncPeriod({
        scope: { orgId: 'org-1', periodYm: '2026-12' },
        credentials: { platform: 'haravan', accessToken: 'tok-1' },
      }),
    ).rejects.toMatchObject({ code: 'POS_RESPONSE_TOO_LARGE' });

    const streamTooLarge = createPosApiConnector('sapo', {
      maxResponseBytes: 1024,
      fetchImpl: async () => chunkedResponse(['a'.repeat(700), 'b'.repeat(700)]),
    });
    await expect(
      streamTooLarge.syncPeriod({
        scope: { orgId: 'org-1', periodYm: '2026-12' },
        credentials: { platform: 'sapo', storeDomain: 'shop.mysapo.net', accessToken: 'tok-2' },
      }),
    ).rejects.toMatchObject({ code: 'POS_RESPONSE_TOO_LARGE' });

    const timedOut = createPosApiConnector('haravan', {
      timeoutMs: 100,
      fetchImpl: async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    });
    await expect(
      timedOut.syncPeriod({
        scope: { orgId: 'org-1', periodYm: '2026-12' },
        credentials: { platform: 'haravan', accessToken: 'tok-1' },
      }),
    ).rejects.toMatchObject({ code: 'POS_REQUEST_TIMEOUT' });

    const wrongCurrency = createPosApiConnector('sapo', {
      fetchImpl: async () =>
        jsonResponse({
          orders: [
            {
              id: 101,
              name: '#1001',
              created_on: '2026-12-03T08:00:00Z',
              currency: 'USD',
              total_line_items_price: '100',
              total_discounts: '0',
            },
          ],
        }),
    });
    await expect(
      wrongCurrency.syncPeriod({
        scope: { orgId: 'org-1', periodYm: '2026-12' },
        credentials: { platform: 'sapo', storeDomain: 'shop.mysapo.net', accessToken: 'tok-2' },
      }),
    ).rejects.toMatchObject({ code: 'POS_INVALID_MONEY' });
  });

  it('Sapo and Haravan handle refund transactions, seller-borne shipping, pagination caps, and testConnection', async () => {
    const sapo = createPosApiConnector('sapo', {
      fetchImpl: async () =>
        jsonResponse({
          orders: [
            {
              id: 1,
              name: 'SO-1',
              created_on: '2026-12-01T10:00:00+07:00',
              total_line_items_price: '500000',
              total_discounts: '50000',
              shipping_lines: [{ price: '30000' }],
              seller_shipping_fee: '10000',
              platform_fee: '15000',
              refunds: [
                {
                  transactions: [
                    { kind: 'refund', status: 'success', amount: '20000' },
                    { kind: 'refund', status: 'failed', amount: '99999' },
                  ],
                },
              ],
              gateway: 'COD',
            },
          ],
        }),
    });
    const sapoRes = await sapo.syncPeriod({
      scope: { orgId: 'org-1', periodYm: '2026-12' },
      credentials: { platform: 'sapo', storeDomain: 'demo.mysapo.net', apiKey: 'k', apiSecret: 's' },
      pageSize: 1,
      maxPages: 1,
    });
    expect(sapoRes.truncated).toBe(true);
    expect(sapoRes.grossRevenue).toBe('500000.00');
    expect(sapoRes.returnsAndDiscounts).toBe('70000.00');
    expect(sapoRes.netRevenue).toBe('430000.00');
    expect(sapoRes.shippingFees).toBe('10000.00');
    expect(sapoRes.platformFees).toBe('15000.00');
    expect(sapoRes.netPayout).toBe('405000.00');
    // COD equals cash collected from the buyer (net goods 430k + buyer shipping 30k), never reduced by seller fees.
    expect(sapoRes.totalCodAmount).toBe('460000.00');

    const haravanAuthFail = createPosApiConnector('haravan', {
      fetchImpl: async () => jsonResponse({ error: 'unauthorized' }, 401),
    });
    const probe = await haravanAuthFail.testConnection({ platform: 'haravan', accessToken: 'bad' });
    expect(probe.state).toBe('wrong_credentials');

    const haravanOk = createPosApiConnector('haravan', {
      fetchImpl: async () => jsonResponse({ orders: [] }),
    });
    expect((await haravanOk.testConnection({ platform: 'haravan', accessToken: 'ok' })).state).toBe('works');
  });

  it('KiotViet computes netPayout from netRevenue less fees (never customer totalPayment) and tracks COD outstanding', async () => {
    const connector = createPosApiConnector('kiotviet', {
      fetchImpl: async (url) => {
        if (url === 'https://id.kiotviet.vn/connect/token') return jsonResponse({ access_token: 'kv-tok' });
        return jsonResponse({
          total: 2,
          data: [
            {
              code: 'HD-COD-0',
              purchaseDate: '2026-12-10T10:00:00',
              status: 1,
              subTotal: '500000',
              discount: '0',
              platformFee: '20000',
              shippingFee: '10000',
              totalPayment: '0',
              payments: [{ method: 'COD' }],
            },
            {
              code: 'HD-PAID-FEE',
              purchaseDate: '2026-12-11T10:00:00',
              status: 1,
              subTotal: '500000',
              discount: '0',
              platformFee: '25000',
              shippingFee: '15000',
              totalPayment: '500000',
              payments: [{ method: 'COD' }],
            },
          ],
        });
      },
    });
    const res = await connector.syncPeriod({
      scope: { orgId: 'org-1', periodYm: '2026-12' },
      credentials: { platform: 'kiotviet', retailer: 'my-shop', clientId: 'cid', clientSecret: 'csec' },
    });
    expect(res.orders[0]?.netPayout).toBe('470000.00');
    expect(res.orders[0]?.customerPaidAmount).toBe('0.00');
    // Buyer still owes full 500k COD regardless of seller-side fees.
    expect(res.orders[0]?.codAmount).toBe('500000.00');
    expect(res.orders[1]?.netPayout).toBe('460000.00');
    expect(res.orders[1]?.customerPaidAmount).toBe('500000.00');
    expect(res.orders[1]?.codAmount).toBe('0.00');
  });

  it('KiotViet sends includeInvoiceDelivery=true and never double-counts invoiceDelivery.price as both seller cost and COD', async () => {
    const connector = createPosApiConnector('kiotviet', {
      fetchImpl: async (url) => {
        if (url === 'https://id.kiotviet.vn/connect/token') return jsonResponse({ access_token: 'kv-tok' });
        expect(url).toContain('includeInvoiceDelivery=true');
        return jsonResponse({
          total: 2,
          data: [
            {
              code: 'HD-DEL-NO-COD',
              purchaseDate: '2026-12-12T10:00:00',
              status: 1,
              subTotal: '500000',
              discount: '0',
              totalPayment: '0',
              invoiceDelivery: { price: '30000' },
              payments: [{ method: 'COD' }],
            },
            {
              code: 'HD-DEL-EXPLICIT',
              purchaseDate: '2026-12-13T10:00:00',
              status: 1,
              subTotal: '500000',
              discount: '0',
              totalPayment: '0',
              invoiceDelivery: { price: '30000', priceCodPayment: '530000' },
              payments: [{ method: 'COD' }],
            },
          ],
        });
      },
    });
    const res = await connector.syncPeriod({
      scope: { orgId: 'org-1', periodYm: '2026-12' },
      credentials: { platform: 'kiotviet', retailer: 'my-shop', clientId: 'cid', clientSecret: 'csec' },
    });
    expect(res.orders[0]?.shippingFees).toBe('30000.00');
    expect(res.orders[0]?.netPayout).toBe('470000.00');
    expect(res.orders[0]?.codAmount).toBe('500000.00');
    expect(res.orders[1]?.shippingFees).toBe('30000.00');
    expect(res.orders[1]?.netPayout).toBe('470000.00');
    expect(res.orders[1]?.codAmount).toBe('530000.00');
  });

  it('caps Haravan pageSize at 50, warns on non-zero total_tax with total_line_items_price, and maps invalid credentials', async () => {
    const seenUrls: string[] = [];
    const haravan = createPosApiConnector('haravan', {
      fetchImpl: async (url) => {
        seenUrls.push(url);
        return jsonResponse({
          orders: [
            {
              id: 7,
              order_number: '#7',
              created_at: '2026-12-08T10:00:00+07:00',
              total_line_items_price: '110000',
              total_tax: '10000',
              total_discounts: '0',
            },
          ],
        });
      },
    });
    const res = await haravan.syncPeriod({
      scope: { orgId: 'org-1', periodYm: '2026-12' },
      credentials: { platform: 'haravan', accessToken: 'ok' },
      pageSize: 100,
    });
    expect(seenUrls[0]).toContain('limit=50');
    expect(res.warnings.some((w) => w.includes('VAT-inclusive'))).toBe(true);

    const badCreds = await haravan.testConnection({ platform: 'haravan', accessToken: '   ' });
    expect(badCreds.state).toBe('wrong_credentials');
  });

  it('verifies Haravan shopId against /com/shop.json on testConnection and syncPeriod', async () => {
    const matchById = createPosApiConnector('haravan', {
      fetchImpl: async (url) => {
        if (url.includes('/com/shop.json')) {
          return jsonResponse({ shop: { id: 987654, myharavan_domain: 'my-shop.myharavan.com' } });
        }
        return jsonResponse({ orders: [] });
      },
    });
    expect(
      (await matchById.testConnection({ platform: 'haravan', accessToken: 'tok', shopId: '987654' })).state,
    ).toBe('works');
    expect(
      (await matchById.testConnection({ platform: 'haravan', accessToken: 'tok', shopId: 'my-shop.myharavan.com' })).state,
    ).toBe('works');
    expect(
      (await matchById.testConnection({ platform: 'haravan', accessToken: 'tok', shopId: 'my-shop' })).state,
    ).toBe('works');

    const mismatch = await matchById.testConnection({
      platform: 'haravan',
      accessToken: 'tok',
      shopId: '111111',
    });
    expect(mismatch.state).toBe('wrong_credentials');
    expect(mismatch.errorCode).toBe('POS_INVALID_CREDENTIALS');

    await expect(
      matchById.syncPeriod({
        scope: { orgId: 'org-1', periodYm: '2026-12' },
        credentials: { platform: 'haravan', accessToken: 'tok', shopId: '111111' },
      }),
    ).rejects.toMatchObject({ code: 'POS_INVALID_CREDENTIALS', status: 403 });
  });

  it('maps non-retryable 4xx (400/404) separately as request_rejected rather than unreachable', async () => {
    for (const status of [400, 404]) {
      const connector = createPosApiConnector('sapo', {
        fetchImpl: async () => jsonResponse({ error: 'bad request' }, status),
      });
      const probe = await connector.testConnection({
        platform: 'sapo',
        storeDomain: 'demo.mysapo.net',
        accessToken: 'tok',
      });
      expect(probe.state, `HTTP ${status}`).toBe('request_rejected');
      expect(probe.errorCode, `HTTP ${status}`).toBe('POS_REQUEST_REJECTED');
    }

    const rateLimited = createPosApiConnector('sapo', {
      fetchImpl: async () => jsonResponse({ error: 'slow down' }, 429),
    });
    expect(
      (await rateLimited.testConnection({ platform: 'sapo', storeDomain: 'demo.mysapo.net', accessToken: 'tok' })).state,
    ).toBe('rate_limited');
  });

  it('preserves lossless raw numeric lexemes on priceCodPayment and total_outstanding', () => {
    const raw =
      '{"priceCodPayment":9007199254740993.25,"total_outstanding":9007199254740995.50}';
    const parsed = parsePosResponseJson(raw) as Record<string, unknown>;
    expect(parsed.priceCodPayment).toBe('9007199254740993.25');
    expect(parsed.total_outstanding).toBe('9007199254740995.50');
  });

  it('preserves decimal.js parity across scientific notation, negative refunds, scale alignment, and huge integers', () => {
    // Scientific notation within bounded exponent range
    expect(formatExactDecimal2(parseExactDecimal('1.5e6', 'total', 'kiotviet'))).toBe('1500000.00');
    expect(formatExactDecimal2(parseExactDecimal('1.23e-4', 'discount', 'sapo'))).toBe('0.00');
    expect(formatExactDecimal2(parseExactDecimal('1.255e1', 'price', 'haravan'))).toBe('12.55');
    expect(formatExactDecimal2(parseExactDecimal('-2.5e3', 'refund_amount', 'sapo'))).toBe('-2500.00');

    // Scale alignment and HALF_UP rounding (avoiding IEEE-754 float drift)
    const sumAligned = parseExactDecimal('0.1', 'a', 'kiotviet')
      .plus(parseExactDecimal('0.2', 'b', 'kiotviet'));
    expect(formatExactDecimal2(sumAligned)).toBe('0.30');

    const mixedScale = parseExactDecimal('1000.1234', 'a', 'sapo')
      .plus(parseExactDecimal('2000.5', 'b', 'sapo'))
      .minus(parseExactDecimal('500.0034', 'c', 'sapo'));
    expect(formatExactDecimal2(mixedScale)).toBe('2500.62');

    // HALF_UP tie-breaking for positive and negative values, and canonical positive zero
    expect(formatExactDecimal2(parseExactDecimal('0.005', 'a', 'kiotviet'))).toBe('0.01');
    expect(formatExactDecimal2(parseExactDecimal('0.015', 'a', 'kiotviet'))).toBe('0.02');
    expect(formatExactDecimal2(parseExactDecimal('-0.005', 'a', 'kiotviet'))).toBe('-0.01');
    expect(formatExactDecimal2(parseExactDecimal('-100.555', 'a', 'sapo'))).toBe('-100.56');
    expect(formatExactDecimal2(parseExactDecimal('-0.001', 'a', 'haravan'))).toBe('0.00');
    expect(formatExactDecimal2(parseExactDecimal('-0.004', 'a', 'haravan'))).toBe('0.00');
    expect(formatExactDecimal2(parseExactDecimal('-0', 'a', 'kiotviet'))).toBe('0.00');

    // Huge integers beyond Number.MAX_SAFE_INTEGER and bounded scale precision (no silent rounding)
    const hugeSum = parseExactDecimal('9007199254740993', 'a', 'kiotviet')
      .plus(parseExactDecimal('9007199254740995', 'b', 'kiotviet'));
    expect(formatExactDecimal2(hugeSum)).toBe('18014398509481988.00');
    const maxPrecisionSum = parseExactDecimal('99999999999999999999', 'a', 'kiotviet')
      .plus(parseExactDecimal('0.000000000000000001', 'b', 'kiotviet'));
    expect(maxPrecisionSum.toFixed()).toBe('99999999999999999999.000000000000000001');
    expect(formatExactDecimal2(maxPrecisionSum)).toBe('99999999999999999999.00');
    // Double-serialized JSON numbers and noisy decimal residue stay accepted (truncated at 18 frac digits)
    expect(formatExactDecimal2(parseExactDecimal('3333.3333333333335', 'discount', 'kiotviet'))).toBe('3333.33');
    expect(formatExactDecimal2(parseExactDecimal('0.30000000000000004', 'discount', 'kiotviet'))).toBe('0.30');
    expect(formatExactDecimal2(parseExactDecimal('0.00499999999999999', 'discount', 'kiotviet'))).toBe('0.00');
    expect(formatExactDecimal2(parseExactDecimal('5.820766091346741e-11', 'discount', 'kiotviet'))).toBe('0.00');
    expect(formatExactDecimal2(parseExactDecimal('0.0012345678901234567', 'discount', 'kiotviet'))).toBe('0.00');
    expect(formatExactDecimal2(parseExactDecimal('3333.333333333333333333333333', 'discount', 'kiotviet'))).toBe('3333.33');
    expect(formatExactDecimal2(parseExactDecimal('0.0000001e-18', 'discount', 'kiotviet'))).toBe('0.00');
    expect(formatExactDecimal2(parseExactDecimal('123.1234567890123456789', 'discount', 'kiotviet'))).toBe('123.12');
    expect(formatExactDecimal2(parseExactDecimal('0000000000000000000000100.500000000000000', 'a', 'kiotviet'))).toBe('100.50');
    expect(formatExactDecimal2(parseExactDecimal('0.000000000000000000000000', 'a', 'kiotviet'))).toBe('0.00');

    // Invalid inputs and integers exceeding supported precision (>20 digits) are rejected explicitly
    const invalidInputs: unknown[] = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '10 000',
      'abc',
      '9.9e25',
      '999999999999999999999',
      {},
    ];
    for (const bad of invalidInputs) {
      expect(() => parseExactDecimal(bad, 'amount', 'kiotviet'), String(bad)).toThrow(PosConnectorError);
    }

    // finalizePosSyncResult clamps strictly negative fees/discounts without false warning on -0.00
    const res = finalizePosSyncResult({
      scope: { orgId: 'org-1', periodYm: '2026-12' },
      platform: 'sapo',
      pagesFetched: 1,
      truncated: false,
      skippedOrderCount: 0,
      orders: [
        {
          orderId: 'SO-REFUND',
          orderDate: '2026-12-05',
          status: 'refunded',
          grossRevenue: '100000.00',
          returnsAndDiscounts: '-5000.00',
          netRevenue: '-50000.25',
          platformFees: '-0.00',
          shippingFees: '-1500.50',
          netPayout: '-51500.75',
          codAmount: '0.00',
        },
      ],
      currencyCode: 'VND',
      sourceDocumentId: 'doc-1',
      syncedAt: '2026-12-06T00:00:00.000Z',
      warnings: [],
    });
    expect(res.returnsAndDiscounts).toBe('0.00');
    expect(res.platformFees).toBe('0.00');
    expect(res.shippingFees).toBe('0.00');
    expect(res.netRevenue).toBe('-50000.25');
    expect(res.netPayout).toBe('-51500.75');
    expect(res.warnings.some((w) => w.includes('returnsAndDiscounts'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('shippingFees'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('platformFees'))).toBe(false);
  });
});
