// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mocked HTTP contract tests for the Multi-Bank & SBV FX Rate Lookup Hub (#7912).
// Zero live network calls: every fetch path uses an injected mock FxRateFetcher.
import { describe, expect, it, vi } from 'vitest';
import { EgressError, type EgressOptions, type EgressResponse, type GuardedRequest } from '@ludy/kernel-runtime';
import {
  FX_RATE_CACHE_MAX_ENTRIES,
  FX_RATE_FRESH_TTL_MS,
  FX_RATE_STALE_TTL_MS,
  FxRateMemoryCache,
  FxRateParseError,
  normalizeCurrencyCode,
  parseBidvPayload,
  parseRateValue,
  parseSbvPayload,
  parseVietcombankJson,
} from '../src/domain/fx-rate-hub.ts';
import {
  FX_RATE_ENDPOINTS,
  FX_RATE_FETCH_TIMEOUT_MS,
  FX_RATE_FORCE_REFRESH_COOLDOWN_MS,
  FX_RATE_FORCE_REFRESH_ROLES,
  FX_RATE_MAX_RESPONSE_BYTES,
  buildFxRateEgressOptions,
  lookupFxRates,
  type FxRateFetcher,
} from '../src/fx-rate-hub.ts';

const SAMPLE_VCB_JSON = JSON.stringify({
  Date: '12/10/2026 9:30:00 AM',
  Data: [
    { currencyCode: 'usd', currencyName: 'US DOLLAR', cash: '25,180.00', transfer: '25,210.00', sell: '25,540.00' },
    { currencyCode: 'EUR', currencyName: 'EURO', cash: '26,400.50', transfer: '26,667.17', sell: '27,848.61' },
    { currencyCode: 'JPY', currencyName: 'YEN', cash: '162.50', transfer: '164.14', sell: '172.81' },
    { currencyCode: 'KRW', currencyName: 'SOUTH KOREAN WON', cash: '-', transfer: '17.85', sell: '19.12' },
    { currencyCode: 'VND', currencyName: 'VIETNAM DONG', cash: '1', transfer: '1', sell: '1' },
  ],
});

const SAMPLE_BIDV_JSON = JSON.stringify({
  hour: '10/12/2026 09:00',
  data: [
    { currency: 'USD', muaTm: '25,200', muaCk: '25,230', ban: '25,530' },
    { currency: 'USD (1-2-5)', muaTm: '25,100', muaCk: '-', ban: '25,530' },
    { currency: 'GBP', muaTm: '31,800.25', muaCk: '31,900.25', ban: '32,950.75' },
    { currency: 'SGD', muaTm: '-', muaCk: '18,800', ban: '19,450' },
  ],
});

const SAMPLE_SBV_JSON = JSON.stringify({
  effectiveDate: '2026-12-10',
  centralRate: '24,256',
  rates: [
    { currency: 'EUR', mid: '25,612.45' },
    { currency: 'CNY', mid: '3,345.10' },
  ],
});

function okResponse(url: string, body: string, contentType = 'application/json'): EgressResponse {
  return {
    url,
    status: 200,
    contentType,
    body: Buffer.from(body, 'utf8'),
    truncated: false,
  };
}

describe('FX Rate Hub JSON domain parsers', () => {
  it('parses Vietcombank JSON feed, normalizes currencies, handles absent cash leg, and computes mid via Decimal', () => {
    const result = parseVietcombankJson(SAMPLE_VCB_JSON);
    expect(result.source).toBe('vietcombank');
    expect(result.effectiveDate).toBe('2026-12-10');
    expect(result.rates).toHaveLength(4);

    const usd = result.rates.find((r) => r.currency === 'USD');
    expect(usd).toEqual({
      currency: 'USD',
      buyCash: '25180',
      buyTransfer: '25210',
      sell: '25540',
      mid: '25375',
      source: 'vietcombank',
      effectiveDate: '2026-12-10',
    });

    const krw = result.rates.find((r) => r.currency === 'KRW');
    expect(krw).toEqual({
      currency: 'KRW',
      buyCash: null,
      buyTransfer: '17.85',
      sell: '19.12',
      mid: '18.485',
      source: 'vietcombank',
      effectiveDate: '2026-12-10',
    });

    expect(result.rates.find((r) => r.currency === 'VND')).toBeUndefined();
  });

  it('parses BIDV JSON payload and skips non-ISO sub-denominations', () => {
    const result = parseBidvPayload(SAMPLE_BIDV_JSON);
    expect(result.source).toBe('bidv');
    expect(result.effectiveDate).toBe('2026-12-10');
    expect(result.rates.map((r) => r.currency)).toEqual(['USD', 'GBP', 'SGD']);

    expect(result.rates[0]).toEqual({
      currency: 'USD',
      buyCash: '25200',
      buyTransfer: '25230',
      sell: '25530',
      mid: '25380',
      source: 'bidv',
      effectiveDate: '2026-12-10',
    });

    expect(result.rates[2]).toEqual({
      currency: 'SGD',
      buyCash: null,
      buyTransfer: '18800',
      sell: '19450',
      mid: '19125',
      source: 'bidv',
      effectiveDate: '2026-12-10',
    });
  });

  it('parses SBV JSON central rate payload and keeps exact decimal precision via parseJsonKeepingNumbers', () => {
    const fromJson = parseSbvPayload(SAMPLE_SBV_JSON);
    expect(fromJson.source).toBe('sbv');
    expect(fromJson.effectiveDate).toBe('2026-12-10');
    expect(fromJson.rates).toEqual([
      { currency: 'USD', buyCash: null, buyTransfer: null, sell: null, mid: '24256', source: 'sbv', effectiveDate: '2026-12-10' },
      { currency: 'EUR', buyCash: null, buyTransfer: null, sell: null, mid: '25612.45', source: 'sbv', effectiveDate: '2026-12-10' },
      { currency: 'CNY', buyCash: null, buyTransfer: null, sell: null, mid: '3345.1', source: 'sbv', effectiveDate: '2026-12-10' },
    ]);

    const numericJson = parseSbvPayload('{"effectiveDate":"2026-12-10","centralRate":24256.125}');
    expect(numericJson.rates[0]?.mid).toBe('24256.125');
  });

  it('rejects non-JSON (XML/HTML) responses fail-closed across all three sources (T12)', () => {
    const xmlSample = '<ExrateList><Exrate CurrencyCode="USD" Buy="25,180" Transfer="25,210" Sell="25,540" /></ExrateList>';
    const htmlSample = '<div>Ngày 10/12/2026: Tỷ giá trung tâm: <strong>24,258</strong> VND/USD</div>';

    expect(() => parseVietcombankJson(xmlSample)).toThrow(FxRateParseError);
    expect(() => parseVietcombankJson(htmlSample)).toThrow(FxRateParseError);
    expect(() => parseBidvPayload(xmlSample)).toThrow(FxRateParseError);
    expect(() => parseBidvPayload(htmlSample)).toThrow(FxRateParseError);
    expect(() => parseSbvPayload(xmlSample)).toThrow(FxRateParseError);
    expect(() => parseSbvPayload(htmlSample)).toThrow(FxRateParseError);
  });

  it('rejects malformed, negative, zero, NaN, and over-scale rates fail-closed', () => {
    expect(() => parseRateValue('-25000', 'test')).toThrow(FxRateParseError);
    expect(() => parseRateValue('0', 'test')).toThrow(FxRateParseError);
    expect(() => parseRateValue('0.00', 'test')).toThrow(FxRateParseError);
    expect(() => parseRateValue('NaN', 'test')).toThrow(FxRateParseError);
    expect(() => parseRateValue('Infinity', 'test')).toThrow(FxRateParseError);
    expect(() => parseRateValue(Number.NaN, 'test')).toThrow(FxRateParseError);
    expect(() => parseRateValue(-10, 'test')).toThrow(FxRateParseError);
    expect(() => parseRateValue('1.12345678901', 'test')).toThrow(FxRateParseError);
    expect(() => parseRateValue('abc', 'test')).toThrow(FxRateParseError);

    expect(() =>
      parseVietcombankJson(JSON.stringify({ Data: [{ currencyCode: 'USD', cash: '-25000', transfer: '25000', sell: '25500' }] })),
    ).toThrow(FxRateParseError);
    expect(() =>
      parseBidvPayload(JSON.stringify({ data: [{ currency: 'USD', muaTm: '0', muaCk: '25200', ban: '25500' }] })),
    ).toThrow(FxRateParseError);
    expect(() =>
      parseSbvPayload(JSON.stringify({ centralRate: 'NaN' })),
    ).toThrow(FxRateParseError);
    expect(() => parseBidvPayload('{not json')).toThrow(FxRateParseError);
  });

  it('normalizes ISO currency codes and rejects book currency VND', () => {
    expect(normalizeCurrencyCode(' usd ')).toBe('USD');
    expect(normalizeCurrencyCode('VND')).toBeNull();
    expect(normalizeCurrencyCode('US')).toBeNull();
    expect(normalizeCurrencyCode('USD1')).toBeNull();
    expect(normalizeCurrencyCode(123)).toBeNull();
  });
});

describe('FxRateMemoryCache', () => {
  it('returns fresh hit within 30 min, stale hit within 24h, null after 24h, and bounds capacity to 64', () => {
    const cache = new FxRateMemoryCache();
    expect(cache.maxEntries).toBe(FX_RATE_CACHE_MAX_ENTRIES);
    const t0 = Date.UTC(2026, 11, 10, 9, 0, 0);

    cache.set(
      'vietcombank',
      { source: 'vietcombank', effectiveDate: '2026-12-10', fetchedAt: new Date(t0).toISOString(), rates: [] },
      t0,
    );

    const fresh = cache.get('vietcombank', t0 + FX_RATE_FRESH_TTL_MS - 1_000);
    expect(fresh?.stale).toBe(false);

    const stale = cache.get('vietcombank', t0 + FX_RATE_FRESH_TTL_MS + 1_000);
    expect(stale?.stale).toBe(true);

    const expired = cache.get('vietcombank', t0 + FX_RATE_STALE_TTL_MS + 1_000);
    expect(expired).toBeNull();

    const smallCache = new FxRateMemoryCache({ maxEntries: 3 });
    for (let i = 0; i < 5; i += 1) {
      smallCache.set(
        `k${i}`,
        { source: 'vietcombank', effectiveDate: '2026-12-10', fetchedAt: new Date(t0 + i).toISOString(), rates: [] },
        t0 + i,
      );
    }
    expect(smallCache.size()).toBe(3);
    expect(smallCache.get('k0', t0 + 10)).toBeNull();
    expect(smallCache.get('k4', t0 + 10)?.stale).toBe(false);
  });
});

describe('lookupFxRates', () => {
  it('enforces hardcoded HTTPS JSON allowlist, timeout, and 512 KB cap on EgressOptions', () => {
    for (const source of ['vietcombank', 'bidv', 'sbv'] as const) {
      const opts = buildFxRateEgressOptions(source);
      const endpoint = FX_RATE_ENDPOINTS[source];
      expect(endpoint.url.startsWith('https://')).toBe(true);
      expect(endpoint.accept).toBe('application/json');
      expect(opts.timeoutMs).toBe(FX_RATE_FETCH_TIMEOUT_MS);
      expect(opts.maxBytes).toBe(FX_RATE_MAX_RESPONSE_BYTES);
      expect(opts.overLimit).toBe('fail');
      expect(opts.httpsOnly).toBe(true);
      expect(opts.hostAllowed?.(endpoint.host)).toBe(true);
      expect(opts.hostAllowed?.('169.254.169.254')).toBe(false);
      expect(opts.hostAllowed?.('evil.example.com')).toBe(false);
    }
  });

  it('caches fresh responses, returns defensive copies, and falls back to stale cache on upstream 500 or timeout', async () => {
    const cache = new FxRateMemoryCache();
    let nowMs = Date.UTC(2026, 11, 10, 9, 0, 0);
    const mockFetch = vi.fn<FxRateFetcher>(async (url: string, _req: GuardedRequest, _opts: EgressOptions) =>
      okResponse(url, SAMPLE_VCB_JSON),
    );

    const first = await lookupFxRates(
      { source: 'vietcombank' },
      { cache, fetcher: mockFetch, now: () => nowMs, enabled: true },
    );
    expect(first.stale).toBe(false);
    expect(first.unavailableReason).toBeNull();
    expect(first.rates).toHaveLength(4);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Mutating returned array must not corrupt cached entries.
    first.rates.pop();
    const second = await lookupFxRates(
      { source: 'vietcombank' },
      { cache, fetcher: mockFetch, now: () => nowMs, enabled: true },
    );
    expect(second.rates).toHaveLength(4);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Within 30-min fresh TTL: served from cache without calling upstream.
    nowMs += 10 * 60 * 1000;
    const cachedHit = await lookupFxRates(
      { source: 'vietcombank', currencies: ['USD'] },
      { cache, fetcher: mockFetch, now: () => nowMs, enabled: true },
    );
    expect(cachedHit.stale).toBe(false);
    expect(cachedHit.rates.map((r) => r.currency)).toEqual(['USD']);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // After 30-min fresh TTL: upstream returns 500 -> stale cache fallback.
    nowMs += 30 * 60 * 1000;
    mockFetch.mockResolvedValueOnce({
      url: FX_RATE_ENDPOINTS.vietcombank.url,
      status: 500,
      contentType: 'text/plain',
      body: Buffer.from('internal error', 'utf8'),
      truncated: false,
    });
    const staleOn500 = await lookupFxRates(
      { source: 'vietcombank', currencies: ['USD'] },
      { cache, fetcher: mockFetch, now: () => nowMs, enabled: true },
    );
    expect(staleOn500.stale).toBe(true);
    expect(staleOn500.unavailableReason).toBe('upstream_unavailable');
    expect(staleOn500.rates[0]?.sell).toBe('25540');

    // Upstream timeout -> stale cache fallback.
    mockFetch.mockRejectedValueOnce(new EgressError('timeout', 'took too long'));
    const staleOnTimeout = await lookupFxRates(
      { source: 'vietcombank', currencies: ['JPY'] },
      { cache, fetcher: mockFetch, now: () => nowMs, enabled: true },
    );
    expect(staleOnTimeout.stale).toBe(true);
    expect(staleOnTimeout.unavailableReason).toBe('upstream_unavailable');
    expect(staleOnTimeout.rates[0]?.currency).toBe('JPY');
  });

  it('coalesces concurrent cold-cache requests into a single upstream fetch (single-flight)', async () => {
    const cache = new FxRateMemoryCache();
    let release!: (res: EgressResponse) => void;
    const deferred = new Promise<EgressResponse>((resolve) => {
      release = resolve;
    });
    const mockFetch = vi.fn<FxRateFetcher>(() => deferred);

    const p1 = lookupFxRates({ source: 'vietcombank', currencies: ['USD'] }, { cache, fetcher: mockFetch, enabled: true });
    const p2 = lookupFxRates({ source: 'vietcombank', currencies: ['JPY'] }, { cache, fetcher: mockFetch, enabled: true });
    const p3 = lookupFxRates({ source: 'vietcombank' }, { cache, fetcher: mockFetch, enabled: true });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    release(okResponse(FX_RATE_ENDPOINTS.vietcombank.url, SAMPLE_VCB_JSON));

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1.rates.map((r) => r.currency)).toEqual(['USD']);
    expect(r2.rates.map((r) => r.currency)).toEqual(['JPY']);
    expect(r3.rates).toHaveLength(4);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('enforces 60s forceRefresh cooldown and owner/admin role guard', async () => {
    expect(FX_RATE_FORCE_REFRESH_ROLES).toEqual(['owner', 'admin']);
    const cache = new FxRateMemoryCache();
    let nowMs = Date.UTC(2026, 11, 10, 9, 0, 0);
    const mockFetch = vi.fn<FxRateFetcher>(async (url) => okResponse(url, SAMPLE_BIDV_JSON));

    await lookupFxRates({ source: 'bidv' }, { cache, fetcher: mockFetch, now: () => nowMs, enabled: true });
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Within 60s cooldown: even owner forceRefresh is ignored and served from cache.
    nowMs += FX_RATE_FORCE_REFRESH_COOLDOWN_MS - 1_000;
    const withinCooldown = await lookupFxRates(
      { source: 'bidv', forceRefresh: true, actorRole: 'owner' },
      { cache, fetcher: mockFetch, now: () => nowMs, enabled: true },
    );
    expect(withinCooldown.stale).toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Past 60s cooldown: viewer and member forceRefresh are still ignored.
    nowMs += 2_000;
    await lookupFxRates(
      { source: 'bidv', forceRefresh: true, actorRole: 'viewer' },
      { cache, fetcher: mockFetch, now: () => nowMs, enabled: true },
    );
    await lookupFxRates(
      { source: 'bidv', forceRefresh: true, actorRole: 'member' },
      { cache, fetcher: mockFetch, now: () => nowMs, enabled: true },
    );
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Past 60s cooldown: admin forceRefresh hits upstream.
    await lookupFxRates(
      { source: 'bidv', forceRefresh: true, actorRole: 'admin' },
      { cache, fetcher: mockFetch, now: () => nowMs, enabled: true },
    );
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('returns empty unavailable response on cold-start failure, HTML error page, or oversized body without throwing', async () => {
    const cache = new FxRateMemoryCache();
    const oversizedFetcher: FxRateFetcher = async (url) => ({
      url,
      status: 200,
      contentType: 'application/json',
      body: Buffer.alloc(FX_RATE_MAX_RESPONSE_BYTES + 1, 0x20),
      truncated: false,
    });

    const oversized = await lookupFxRates(
      { source: 'bidv' },
      { cache, fetcher: oversizedFetcher, enabled: true },
    );
    expect(oversized).toEqual({
      source: 'bidv',
      effectiveDate: null,
      fetchedAt: null,
      stale: true,
      unavailableReason: 'upstream_unavailable',
      rates: [],
    });

    const htmlFetcher: FxRateFetcher = async (url) => okResponse(url, '<html><body>Maintenance</body></html>', 'text/html');
    const htmlRejected = await lookupFxRates(
      { source: 'sbv' },
      { cache, fetcher: htmlFetcher, enabled: true },
    );
    expect(htmlRejected).toEqual({
      source: 'sbv',
      effectiveDate: null,
      fetchedAt: null,
      stale: true,
      unavailableReason: 'upstream_unavailable',
      rates: [],
    });

    const offlineFetcher: FxRateFetcher = async () => {
      throw new EgressError('network', 'offline');
    };
    const offline = await lookupFxRates(
      { source: 'vietcombank' },
      { cache, fetcher: offlineFetcher, enabled: true },
    );
    expect(offline).toEqual({
      source: 'vietcombank',
      effectiveDate: null,
      fetchedAt: null,
      stale: true,
      unavailableReason: 'upstream_unavailable',
      rates: [],
    });
  });

  it('checks disabled kill switch before returning fresh cache hit and skips network calls', async () => {
    const cache = new FxRateMemoryCache();
    const nowMs = Date.UTC(2026, 11, 10, 9, 0, 0);
    const fetcher = vi.fn<FxRateFetcher>(async (url) => okResponse(url, SAMPLE_BIDV_JSON));

    // Cold cache + disabled -> empty disabled response, zero fetches.
    const coldDisabled = await lookupFxRates({ source: 'vietcombank' }, { cache, fetcher, now: () => nowMs, enabled: false });
    expect(fetcher).not.toHaveBeenCalled();
    expect(coldDisabled.stale).toBe(true);
    expect(coldDisabled.unavailableReason).toBe('disabled');
    expect(coldDisabled.rates).toEqual([]);

    // Populate fresh cache for bidv, then disable hub -> immediately reports disabled + stale.
    await lookupFxRates({ source: 'bidv' }, { cache, fetcher, now: () => nowMs, enabled: true });
    expect(fetcher).toHaveBeenCalledTimes(1);

    const warmDisabled = await lookupFxRates({ source: 'bidv', currencies: ['USD'] }, { cache, fetcher, now: () => nowMs + 1_000, enabled: false });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(warmDisabled.stale).toBe(true);
    expect(warmDisabled.unavailableReason).toBe('disabled');
    expect(warmDisabled.rates.map((r) => r.currency)).toEqual(['USD']);
  });
});
