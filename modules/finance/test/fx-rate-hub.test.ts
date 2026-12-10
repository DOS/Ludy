// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain unit tests for the Multi-Bank & SBV FX Rate Lookup Hub JSON parsers and bounded TTL cache (#7912).
import { describe, expect, it } from 'vitest';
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
