// SPDX-License-Identifier: AGPL-3.0-only
// Mocked HTTP contract tests for the apps/kernel Multi-Bank & SBV FX Rate Lookup Hub adapter (#7912).
// Zero live network calls: every fetch path uses an injected mock FxRateFetcher.
import { describe, expect, it, vi } from 'vitest';
import { EgressError, type EgressOptions, type EgressResponse, type GuardedRequest } from '@ludy/kernel-runtime';
import { FxRateMemoryCache } from '@ludy/mod-finance';
import {
  FX_RATE_ENDPOINTS,
  FX_RATE_FAILURE_BACKOFF_BASE_MS,
  FX_RATE_FAILURE_BACKOFF_MAX_MS,
  FX_RATE_FETCH_TIMEOUT_MS,
  FX_RATE_FORCE_REFRESH_COOLDOWN_MS,
  FX_RATE_FORCE_REFRESH_ROLES,
  FX_RATE_MAX_RESPONSE_BYTES,
  FX_RATE_WAF_BACKOFF_BASE_MS,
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
  ],
});

const SAMPLE_BIDV_JSON = JSON.stringify({
  hour: '10/12/2026 09:00',
  data: [
    { currency: 'USD', muaTm: '25,200', muaCk: '25,230', ban: '25,530' },
    { currency: 'GBP', muaTm: '31,800.25', muaCk: '31,900.25', ban: '32,950.75' },
  ],
});

function okResponse(url: string, body: string, contentType: string | null = 'application/json'): EgressResponse {
  return {
    url,
    status: 200,
    contentType,
    body: Buffer.from(body, 'utf8'),
    truncated: false,
  };
}

const SAMPLE_SBV_JSON = JSON.stringify({
  effectiveDate: '2026-12-10',
  centralRate: '24,256',
});

const SAMPLE_WAF_REJECTED_HTML =
  '<html><head><title>Request Rejected</title></head><body>The requested URL was rejected. Please consult with your administrator.<br><br>Your support ID is: 9876543210123456789</body></html>';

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

    // Advance past 60s failure backoff so the upstream timeout path is exercised -> stale cache fallback.
    nowMs += FX_RATE_FAILURE_BACKOFF_BASE_MS;
    mockFetch.mockRejectedValueOnce(new EgressError('timeout', 'took too long'));
    const staleOnTimeout = await lookupFxRates(
      { source: 'vietcombank', currencies: ['JPY'] },
      { cache, fetcher: mockFetch, now: () => nowMs, enabled: true },
    );
    expect(staleOnTimeout.stale).toBe(true);
    expect(staleOnTimeout.unavailableReason).toBe('upstream_unavailable');
    expect(staleOnTimeout.rates[0]?.currency).toBe('JPY');
    expect(mockFetch).toHaveBeenCalledTimes(3);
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

  it('rejects HTTP 200 HTML "Request Rejected" WAF responses without leaking HTML and applies exponential WAF backoff (#14312)', async () => {
    const cache = new FxRateMemoryCache();
    let nowMs = Date.UTC(2027, 0, 1, 12, 0, 0);
    const fetcher = vi.fn<FxRateFetcher>(async (url) =>
      okResponse(url, SAMPLE_WAF_REJECTED_HTML, 'text/html; charset=utf-8'),
    );
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const first = await lookupFxRates({ source: 'sbv' }, { cache, fetcher, now: () => nowMs, enabled: true });
      expect(first).toEqual({
        source: 'sbv',
        effectiveDate: null,
        fetchedAt: null,
        stale: true,
        unavailableReason: 'upstream_unavailable',
        rates: [],
      });
      const serialized = JSON.stringify(first).toLowerCase();
      expect(serialized).not.toContain('request rejected');
      expect(serialized).not.toContain('9876543210123456789');
      expect(serialized).not.toContain('<html');
      expect(logSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
      expect(fetcher).toHaveBeenCalledTimes(1);

      // Repeated requests (including owner forceRefresh) inside 15m WAF backoff must not hammer upstream.
      nowMs += FX_RATE_WAF_BACKOFF_BASE_MS - 1_000;
      const backedOff = await lookupFxRates(
        { source: 'sbv', forceRefresh: true, actorRole: 'owner' },
        { cache, fetcher, now: () => nowMs, enabled: true },
      );
      expect(backedOff.stale).toBe(true);
      expect(backedOff.unavailableReason).toBe('upstream_unavailable');
      expect(fetcher).toHaveBeenCalledTimes(1);

      // After 15m backoff expires, one probe fires; second WAF rejection doubles backoff to 30m.
      nowMs += 1_000;
      await lookupFxRates({ source: 'sbv' }, { cache, fetcher, now: () => nowMs, enabled: true });
      expect(fetcher).toHaveBeenCalledTimes(2);

      nowMs += FX_RATE_WAF_BACKOFF_BASE_MS * 2 - 1_000;
      await lookupFxRates({ source: 'sbv' }, { cache, fetcher, now: () => nowMs, enabled: true });
      expect(fetcher).toHaveBeenCalledTimes(2);

      // Third failure hits the 60m cap; subsequent recovery clears backoff immediately.
      nowMs += 1_000;
      await lookupFxRates({ source: 'sbv' }, { cache, fetcher, now: () => nowMs, enabled: true });
      expect(fetcher).toHaveBeenCalledTimes(3);

      nowMs += FX_RATE_FAILURE_BACKOFF_MAX_MS - 1_000;
      await lookupFxRates({ source: 'sbv' }, { cache, fetcher, now: () => nowMs, enabled: true });
      expect(fetcher).toHaveBeenCalledTimes(3);

      nowMs += 1_000;
      fetcher.mockResolvedValueOnce(okResponse(FX_RATE_ENDPOINTS.sbv.url, SAMPLE_SBV_JSON, 'application/json; charset=utf-8'));
      const recovered = await lookupFxRates({ source: 'sbv' }, { cache, fetcher, now: () => nowMs, enabled: true });
      expect(fetcher).toHaveBeenCalledTimes(4);
      expect(recovered.stale).toBe(false);
      expect(recovered.unavailableReason).toBeNull();
      expect(recovered.rates[0]?.mid).toBe('24256');
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('rejects disguised HTML WAF body with JSON content-type and rejects non-JSON content-type early (#14312)', async () => {
    const cache = new FxRateMemoryCache();
    let nowMs = Date.UTC(2027, 0, 1, 12, 0, 0);

    // Disguised HTML/WAF response claiming application/json.
    const disguisedFetcher = vi.fn<FxRateFetcher>(async (url) =>
      okResponse(url, `\uFEFF  ${SAMPLE_WAF_REJECTED_HTML}`, 'application/json'),
    );
    const disguised = await lookupFxRates(
      { source: 'sbv' },
      { cache, fetcher: disguisedFetcher, now: () => nowMs, enabled: true },
    );
    expect(disguised.stale).toBe(true);
    expect(disguised.unavailableReason).toBe('upstream_unavailable');
    expect(disguised.rates).toEqual([]);
    expect(JSON.stringify(disguised).toLowerCase()).not.toContain('request rejected');
    expect(disguisedFetcher).toHaveBeenCalledTimes(1);

    // Within WAF backoff, disguised rejection is not refetched.
    nowMs += FX_RATE_WAF_BACKOFF_BASE_MS - 1_000;
    await lookupFxRates({ source: 'sbv' }, { cache, fetcher: disguisedFetcher, now: () => nowMs, enabled: true });
    expect(disguisedFetcher).toHaveBeenCalledTimes(1);

    // Non-JSON content-type (text/plain) rejected early even when body looks like JSON, and triggers WAF backoff.
    const plainFetcher = vi.fn<FxRateFetcher>(async (url) =>
      okResponse(url, SAMPLE_BIDV_JSON, 'text/plain; charset=utf-8'),
    );
    const plain = await lookupFxRates(
      { source: 'bidv' },
      { cache, fetcher: plainFetcher, now: () => nowMs, enabled: true },
    );
    expect(plain.stale).toBe(true);
    expect(plain.unavailableReason).toBe('upstream_unavailable');
    expect(plain.rates).toEqual([]);
    expect(plainFetcher).toHaveBeenCalledTimes(1);

    nowMs += 60_000;
    await lookupFxRates({ source: 'bidv' }, { cache, fetcher: plainFetcher, now: () => nowMs, enabled: true });
    expect(plainFetcher).toHaveBeenCalledTimes(1);

    // vietcombank direct JSON feed with charset, +json, or null content-type continues to work cleanly.
    const vcbFetcher = vi.fn<FxRateFetcher>(async (url) =>
      okResponse(url, SAMPLE_VCB_JSON, 'application/vnd.api+json; charset=utf-8'),
    );
    const vcb = await lookupFxRates(
      { source: 'vietcombank', currencies: ['USD'] },
      { cache, fetcher: vcbFetcher, now: () => nowMs, enabled: true },
    );
    expect(vcb.stale).toBe(false);
    expect(vcb.unavailableReason).toBeNull();
    expect(vcb.rates[0]?.sell).toBe('25540');

    // Omitted content-type (null) with valid JSON also works; HTML with null content-type is rejected.
    const nullCache = new FxRateMemoryCache();
    const nullJson = await lookupFxRates(
      { source: 'bidv', currencies: ['USD'] },
      { cache: nullCache, fetcher: async (url) => okResponse(url, SAMPLE_BIDV_JSON, null), now: () => nowMs, enabled: true },
    );
    expect(nullJson.stale).toBe(false);
    expect(nullJson.rates[0]?.sell).toBe('25530');

    const nullHtml = await lookupFxRates(
      { source: 'sbv' },
      { cache: nullCache, fetcher: async (url) => okResponse(url, SAMPLE_WAF_REJECTED_HTML, null), now: () => nowMs, enabled: true },
    );
    expect(nullHtml.stale).toBe(true);
    expect(nullHtml.unavailableReason).toBe('upstream_unavailable');
  });

  it('preserves stale-cache fallback during WAF backoff, keeps fresh cache on failed forceRefresh, and applies transient backoff (#14312)', async () => {
    const cache = new FxRateMemoryCache();
    let nowMs = Date.UTC(2027, 0, 1, 9, 0, 0);
    const fetcher = vi.fn<FxRateFetcher>(async (url) => okResponse(url, SAMPLE_SBV_JSON, 'application/json'));

    // Seed cache with valid SBV rates.
    const seeded = await lookupFxRates({ source: 'sbv' }, { cache, fetcher, now: () => nowMs, enabled: true });
    expect(seeded.stale).toBe(false);
    expect(seeded.rates[0]?.mid).toBe('24256');
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Admin forceRefresh hits WAF page -> caller sees stale unavailable, failure backoff starts,
    // while regular reader still gets the fresh cached rate.
    nowMs += FX_RATE_FORCE_REFRESH_COOLDOWN_MS + 1_000;
    fetcher.mockResolvedValueOnce(okResponse(FX_RATE_ENDPOINTS.sbv.url, SAMPLE_WAF_REJECTED_HTML, 'text/html'));
    const failedForce = await lookupFxRates(
      { source: 'sbv', forceRefresh: true, actorRole: 'admin' },
      { cache, fetcher, now: () => nowMs, enabled: true },
    );
    expect(failedForce.stale).toBe(true);
    expect(failedForce.unavailableReason).toBe('upstream_unavailable');
    expect(failedForce.rates[0]?.mid).toBe('24256');
    expect(fetcher).toHaveBeenCalledTimes(2);

    const normalWhileFresh = await lookupFxRates({ source: 'sbv' }, { cache, fetcher, now: () => nowMs, enabled: true });
    expect(normalWhileFresh.stale).toBe(false);
    expect(normalWhileFresh.rates[0]?.mid).toBe('24256');
    expect(fetcher).toHaveBeenCalledTimes(2);

    // Advance past 30m fresh TTL (and past 15m WAF backoff): upstream fails with HTTP 500 -> consecutive failure 2 (2m backoff) + stale fallback.
    nowMs += 31 * 60 * 1000;
    fetcher.mockResolvedValueOnce({
      url: FX_RATE_ENDPOINTS.sbv.url,
      status: 500,
      contentType: 'text/plain',
      body: Buffer.from('error', 'utf8'),
      truncated: false,
    });
    const staleOn500 = await lookupFxRates({ source: 'sbv' }, { cache, fetcher, now: () => nowMs, enabled: true });
    expect(staleOn500.stale).toBe(true);
    expect(staleOn500.unavailableReason).toBe('upstream_unavailable');
    expect(staleOn500.rates[0]?.mid).toBe('24256');
    expect(fetcher).toHaveBeenCalledTimes(3);

    nowMs += FX_RATE_FAILURE_BACKOFF_BASE_MS - 1_000;
    const staleDuringBackoff = await lookupFxRates({ source: 'sbv' }, { cache, fetcher, now: () => nowMs, enabled: true });
    expect(staleDuringBackoff.stale).toBe(true);
    expect(staleDuringBackoff.unavailableReason).toBe('upstream_unavailable');
    expect(staleDuringBackoff.rates[0]?.mid).toBe('24256');
    expect(fetcher).toHaveBeenCalledTimes(3);

    // Kill switch takes precedence over active backoff.
    const disabledDuringBackoff = await lookupFxRates(
      { source: 'sbv' },
      { cache, fetcher, now: () => nowMs, enabled: false },
    );
    expect(disabledDuringBackoff.unavailableReason).toBe('disabled');
    expect(disabledDuringBackoff.rates[0]?.mid).toBe('24256');
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('classifies HTTP 403 HTML/WAF rejection with WAF backoff without leaking HTML (#14312)', async () => {
    const cache = new FxRateMemoryCache();
    let nowMs = Date.UTC(2027, 0, 1, 12, 0, 0);
    const fetcher = vi.fn<FxRateFetcher>(async (url) => ({
      url,
      status: 403,
      contentType: 'text/html; charset=utf-8',
      body: Buffer.from(SAMPLE_WAF_REJECTED_HTML, 'utf8'),
      truncated: false,
    }));

    const first = await lookupFxRates({ source: 'sbv' }, { cache, fetcher, now: () => nowMs, enabled: true });
    expect(first.stale).toBe(true);
    expect(first.unavailableReason).toBe('upstream_unavailable');
    expect(first.rates).toEqual([]);
    expect(JSON.stringify(first).toLowerCase()).not.toContain('request rejected');
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Must remain backed off past the 60s transient window (15m WAF backoff applies).
    nowMs += FX_RATE_WAF_BACKOFF_BASE_MS - 1_000;
    const backedOff = await lookupFxRates({ source: 'sbv' }, { cache, fetcher, now: () => nowMs, enabled: true });
    expect(backedOff.stale).toBe(true);
    expect(backedOff.unavailableReason).toBe('upstream_unavailable');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('clears failure backoff if system clock moves backwards (#14312)', async () => {
    const cache = new FxRateMemoryCache();
    let nowMs = Date.UTC(2027, 0, 1, 12, 0, 0);
    const fetcher = vi.fn<FxRateFetcher>(async (url) => okResponse(url, SAMPLE_WAF_REJECTED_HTML, 'text/html'));

    await lookupFxRates({ source: 'sbv' }, { cache, fetcher, now: () => nowMs, enabled: true });
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Clock steps back by 10 minutes: failure state is cleared and probe succeeds.
    nowMs -= 10 * 60 * 1000;
    fetcher.mockResolvedValueOnce(okResponse(FX_RATE_ENDPOINTS.sbv.url, SAMPLE_SBV_JSON, 'application/json'));
    const recovered = await lookupFxRates({ source: 'sbv' }, { cache, fetcher, now: () => nowMs, enabled: true });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(recovered.stale).toBe(false);
    expect(recovered.rates[0]?.mid).toBe('24256');
  });
});
