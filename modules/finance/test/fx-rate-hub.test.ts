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
  parseVietcombankXml,
} from '../src/domain/fx-rate-hub.ts';
import {
  FX_RATE_ENDPOINTS,
  FX_RATE_FETCH_TIMEOUT_MS,
  FX_RATE_MAX_RESPONSE_BYTES,
  buildFxRateEgressOptions,
  createFxRatesReferenceQuery,
  financeFxRatesReferenceQuery,
  lookupFxRates,
  type FxRateFetcher,
} from '../src/fx-rate-hub.ts';

const SAMPLE_VCB_XML = `<?xml version="1.0" encoding="utf-8"?>
<ExrateList>
  <DateTime>12/10/2026 9:30:00 AM</DateTime>
  <Exrate CurrencyCode="usd" CurrencyName="US DOLLAR" Buy="25,180.00" Transfer="25,210.00" Sell="25,540.00" />
  <Exrate CurrencyCode="EUR" CurrencyName="EURO" Buy="26,400.50" Transfer="26,667.17" Sell="27,848.61" />
  <Exrate CurrencyCode="JPY" CurrencyName="YEN" Buy="162.50" Transfer="164.14" Sell="172.81" />
  <Exrate CurrencyCode="KRW" CurrencyName="SOUTH KOREAN WON" Buy="-" Transfer="17.85" Sell="19.12" />
  <Exrate CurrencyCode="VND" CurrencyName="VIETNAM DONG" Buy="1" Transfer="1" Sell="1" />
</ExrateList>`;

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

function okResponse(url: string, body: string, contentType = 'text/plain'): EgressResponse {
  return {
    url,
    status: 200,
    contentType,
    body: Buffer.from(body, 'utf8'),
    truncated: false,
  };
}

describe('FX Rate Hub domain parsers', () => {
  it('parses Vietcombank XML feed, normalizes currencies, handles absent cash leg, and computes mid via Decimal', () => {
    const result = parseVietcombankXml(SAMPLE_VCB_XML);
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

  it('parses SBV JSON, XML, and HTML central rate payloads', () => {
    const fromJson = parseSbvPayload(SAMPLE_SBV_JSON);
    expect(fromJson.source).toBe('sbv');
    expect(fromJson.effectiveDate).toBe('2026-12-10');
    expect(fromJson.rates).toEqual([
      { currency: 'USD', buyCash: null, buyTransfer: null, sell: null, mid: '24256', source: 'sbv', effectiveDate: '2026-12-10' },
      { currency: 'EUR', buyCash: null, buyTransfer: null, sell: null, mid: '25612.45', source: 'sbv', effectiveDate: '2026-12-10' },
      { currency: 'CNY', buyCash: null, buyTransfer: null, sell: null, mid: '3345.1', source: 'sbv', effectiveDate: '2026-12-10' },
    ]);

    const fromXml = parseSbvPayload('<SbvRates date="2026-12-10"><Rate CurrencyCode="USD" CentralRate="24,260" /></SbvRates>');
    expect(fromXml.rates).toEqual([
      { currency: 'USD', buyCash: null, buyTransfer: null, sell: null, mid: '24260', source: 'sbv', effectiveDate: '2026-12-10' },
    ]);

    const fromHtml = parseSbvPayload('<div>Ngày 10/12/2026: Tỷ giá trung tâm: <strong>24,258</strong> VND/USD</div>');
    expect(fromHtml.effectiveDate).toBe('2026-12-10');
    expect(fromHtml.rates).toEqual([
      { currency: 'USD', buyCash: null, buyTransfer: null, sell: null, mid: '24258', source: 'sbv', effectiveDate: '2026-12-10' },
    ]);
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
      parseVietcombankXml('<ExrateList><Exrate CurrencyCode="USD" Buy="-25000" Transfer="25000" Sell="25500" /></ExrateList>'),
    ).toThrow(FxRateParseError);
    expect(() =>
      parseBidvPayload(JSON.stringify({ data: [{ currency: 'USD', muaTm: '0', muaCk: '25200', ban: '25500' }] })),
    ).toThrow(FxRateParseError);
    expect(() =>
      parseSbvPayload(JSON.stringify({ centralRate: 'NaN' })),
    ).toThrow(FxRateParseError);
    expect(() => parseVietcombankXml('<html>not xml</html>')).toThrow(FxRateParseError);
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

describe('lookupFxRates and finance.fx_rates.reference query', () => {
  it('enforces hardcoded HTTPS allowlist, timeout, and 512 KB cap on EgressOptions', () => {
    for (const source of ['vietcombank', 'bidv', 'sbv'] as const) {
      const opts = buildFxRateEgressOptions(source);
      const endpoint = FX_RATE_ENDPOINTS[source];
      expect(endpoint.url.startsWith('https://')).toBe(true);
      expect(opts.timeoutMs).toBe(FX_RATE_FETCH_TIMEOUT_MS);
      expect(opts.maxBytes).toBe(FX_RATE_MAX_RESPONSE_BYTES);
      expect(opts.overLimit).toBe('fail');
      expect(opts.httpsOnly).toBe(true);
      expect(opts.hostAllowed?.(endpoint.host)).toBe(true);
      expect(opts.hostAllowed?.('169.254.169.254')).toBe(false);
      expect(opts.hostAllowed?.('evil.example.com')).toBe(false);
    }
  });

  it('caches fresh responses and falls back to stale cache on upstream 500 or timeout', async () => {
    const cache = new FxRateMemoryCache();
    let nowMs = Date.UTC(2026, 11, 10, 9, 0, 0);
    const mockFetch = vi.fn<FxRateFetcher>(async (url: string, _req: GuardedRequest, _opts: EgressOptions) =>
      okResponse(url, SAMPLE_VCB_XML, 'application/xml'),
    );

    const first = await lookupFxRates(
      { source: 'vietcombank', currencies: ['usd', 'jpy'] },
      { cache, fetcher: mockFetch, now: () => nowMs, enabled: true },
    );
    expect(first.stale).toBe(false);
    expect(first.unavailableReason).toBeNull();
    expect(first.rates.map((r) => r.currency)).toEqual(['USD', 'JPY']);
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

  it('returns empty unavailable response on cold-start failure or oversized body without throwing', async () => {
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

    const offlineFetcher: FxRateFetcher = async () => {
      throw new EgressError('network', 'offline');
    };
    const offline = await lookupFxRates(
      { source: 'sbv' },
      { cache, fetcher: offlineFetcher, enabled: true },
    );
    expect(offline).toEqual({
      source: 'sbv',
      effectiveDate: null,
      fetchedAt: null,
      stale: true,
      unavailableReason: 'upstream_unavailable',
      rates: [],
    });
  });

  it('skips network calls completely when disabled', async () => {
    const cache = new FxRateMemoryCache();
    const fetcher = vi.fn<FxRateFetcher>();
    const res = await lookupFxRates({ source: 'vietcombank' }, { cache, fetcher, enabled: false });
    expect(fetcher).not.toHaveBeenCalled();
    expect(res.stale).toBe(true);
    expect(res.unavailableReason).toBe('disabled');
    expect(res.rates).toEqual([]);
  });

  it('registers read-only query finance.fx_rates.reference for all member roles', async () => {
    expect(financeFxRatesReferenceQuery.name).toBe('finance.fx_rates.reference');
    expect(financeFxRatesReferenceQuery.access).toEqual(['owner', 'admin', 'member', 'viewer']);

    const cache = new FxRateMemoryCache();
    const fetcher: FxRateFetcher = async (url) => okResponse(url, SAMPLE_BIDV_JSON, 'application/json');
    const query = createFxRatesReferenceQuery({ cache, fetcher, enabled: true });
    const parsedInput = query.input.parse({ source: 'bidv', currencies: ['USD'] });
    const result = await query.handler({} as never, parsedInput);
    expect(result.source).toBe('bidv');
    expect(result.stale).toBe(false);
    expect(result.rates).toHaveLength(1);
    expect(result.rates[0]?.currency).toBe('USD');
  });
});
