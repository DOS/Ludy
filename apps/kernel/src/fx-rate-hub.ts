// SPDX-License-Identifier: AGPL-3.0-only
// Multi-Bank & SBV FX Rate Lookup Hub network adapter (#7912, #14312, kept in apps/kernel per #1653 job-egress invariant).
// Fetches public daily JSON FX rates strictly from hardcoded allowlisted HTTPS endpoints via guardedRequest (zero user-supplied URLs),
// enforces 5s timeout and 512 KB response limit, rejects non-JSON and HTML/WAF "Request Rejected" responses fail-closed without leaking
// raw upstream content, applies per-source exponential failure backoff, coalesces concurrent upstream fetches per source, enforces a 60s
// cooldown and role guard on forceRefresh, and falls back gracefully to cached stale rates or an empty unavailable response offline.
// Callers invoke lookupFxRates strictly outside any PostgreSQL transaction (see apps/kernel/src/rpc.ts financeFxRates.reference).
import type { MemberRole } from '@ludy/db';
import { guardedRequest, type EgressOptions, type EgressResponse, type GuardedRequest } from '@ludy/kernel-runtime';
import {
  FxRateMemoryCache,
  FxRateParseError,
  normalizeCurrencyCode,
  parseBidvPayload,
  parseSbvPayload,
  parseVietcombankJson,
  type FxRateFeedResult,
  type FxRateQuote,
  type FxRateSource,
} from '@ludy/mod-finance';

export const FX_RATE_FETCH_TIMEOUT_MS = 5_000;
export const FX_RATE_MAX_RESPONSE_BYTES = 512 * 1024;
export const FX_RATE_FORCE_REFRESH_COOLDOWN_MS = 60_000;
export const FX_RATE_FORCE_REFRESH_ROLES: readonly MemberRole[] = ['owner', 'admin'];
export const FX_RATE_FAILURE_BACKOFF_BASE_MS = 60_000;
export const FX_RATE_WAF_BACKOFF_BASE_MS = 15 * 60 * 1000;
export const FX_RATE_FAILURE_BACKOFF_MAX_MS = 60 * 60 * 1000;
const FX_RATE_BODY_SNIFF_BYTES = 4096;

export interface FxRateEndpoint {
  readonly url: string;
  readonly host: string;
  readonly accept: string;
}

// Compiled, immutable allowlist of official Vietnamese JSON FX rate feeds. Tenant input never supplies or modifies URLs.
// Note: SBV's portal URL may return an HTML/WAF "Request Rejected" page depending on caller network; HTML and non-JSON
// responses are rejected fail-closed with exponential backoff and never leaked to logs or callers.
export const FX_RATE_ENDPOINTS: Readonly<Record<FxRateSource, FxRateEndpoint>> = {
  vietcombank: {
    url: 'https://www.vietcombank.com.vn/api/exchangerates',
    host: 'www.vietcombank.com.vn',
    accept: 'application/json',
  },
  bidv: {
    url: 'https://bidv.com.vn/ServicesBIDV/ExchangeDetailServlet',
    host: 'bidv.com.vn',
    accept: 'application/json',
  },
  sbv: {
    url: 'https://www.sbv.gov.vn/webcenter/portal/vi/menu/rm/tg',
    host: 'www.sbv.gov.vn',
    accept: 'application/json',
  },
};

export type FxRateFetcher = (
  url: string,
  request: GuardedRequest,
  options: EgressOptions,
) => Promise<EgressResponse>;

export type FxRateUnavailableReason = 'upstream_unavailable' | 'disabled' | null;

export interface FxRatesReferenceResult {
  readonly source: FxRateSource;
  readonly effectiveDate: string | null;
  readonly fetchedAt: string | null;
  readonly stale: boolean;
  readonly unavailableReason: FxRateUnavailableReason;
  readonly rates: FxRateQuote[];
}

export interface FxRateLookupParams {
  readonly source: FxRateSource;
  readonly currencies?: readonly string[];
  readonly forceRefresh?: boolean;
  readonly actorRole?: MemberRole;
}

export interface FxRateHubDeps {
  readonly cache?: FxRateMemoryCache;
  readonly fetcher?: FxRateFetcher;
  readonly now?: () => number;
  readonly enabled?: boolean;
  readonly forceRefreshCooldownMs?: number;
  readonly failureBackoffBaseMs?: number;
  readonly wafBackoffBaseMs?: number;
  readonly failureBackoffMaxMs?: number;
}

type FxRateUpstreamFailureKind =
  | 'http_status'
  | 'response_too_large'
  | 'non_json_content_type'
  | 'html_waf_rejected'
  | 'parse_error'
  | 'network_error';

class FxRateUpstreamFailure extends Error {
  readonly kind: FxRateUpstreamFailureKind;
  constructor(kind: FxRateUpstreamFailureKind, message: string) {
    super(message);
    this.name = 'FxRateUpstreamFailure';
    this.kind = kind;
  }
}

interface FxRateFailureState {
  readonly consecutiveFailures: number;
  readonly lastFailedAtMs: number;
  readonly retryAfterMs: number;
}

interface FxRateBackoffConfig {
  readonly failureBaseMs: number;
  readonly wafBaseMs: number;
  readonly maxMs: number;
}

interface FxRateFetchOutcome {
  readonly effectiveDate: string | null;
  readonly fetchedAt: string | null;
  readonly stale: boolean;
  readonly unavailableReason: FxRateUnavailableReason;
  readonly rates: readonly FxRateQuote[];
}

const defaultCache = new FxRateMemoryCache();
const inFlightByCache = new WeakMap<FxRateMemoryCache, Map<FxRateSource, Promise<FxRateFetchOutcome>>>();
const failuresByCache = new WeakMap<FxRateMemoryCache, Map<FxRateSource, FxRateFailureState>>();

function inFlightMapFor(cache: FxRateMemoryCache): Map<FxRateSource, Promise<FxRateFetchOutcome>> {
  let map = inFlightByCache.get(cache);
  if (map === undefined) {
    map = new Map<FxRateSource, Promise<FxRateFetchOutcome>>();
    inFlightByCache.set(cache, map);
  }
  return map;
}

function failureMapFor(cache: FxRateMemoryCache): Map<FxRateSource, FxRateFailureState> {
  let map = failuresByCache.get(cache);
  if (map === undefined) {
    map = new Map<FxRateSource, FxRateFailureState>();
    failuresByCache.set(cache, map);
  }
  return map;
}

function normalizeMediaType(contentType: string | null): string | null {
  if (contentType === null) return null;
  const semi = contentType.indexOf(';');
  const raw = (semi === -1 ? contentType : contentType.slice(0, semi)).trim().toLowerCase();
  return raw === '' ? null : raw;
}

function isHtmlMediaType(mediaType: string): boolean {
  return mediaType === 'text/html' || mediaType === 'application/xhtml+xml';
}

function isJsonMediaType(mediaType: string): boolean {
  return (
    mediaType === 'application/json' ||
    mediaType === 'text/json' ||
    (mediaType.startsWith('application/') &&
      mediaType.endsWith('+json') &&
      mediaType.length > 'application/+json'.length)
  );
}

// Bounded prefix sniff for HTML markup or WAF "Request Rejected" pages (even if served with HTTP 200 or JSON content-type).
function isHtmlOrWafBody(body: Buffer): boolean {
  if (body.byteLength === 0) return false;
  const sample = body
    .subarray(0, Math.min(body.byteLength, FX_RATE_BODY_SNIFF_BYTES))
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart();
  if (sample.startsWith('<')) return true;
  const lower = sample.toLowerCase();
  return (
    lower.includes('<!doctype') ||
    lower.includes('<html') ||
    lower.includes('<head') ||
    lower.includes('<body') ||
    lower.includes('<title') ||
    lower.includes('request rejected') ||
    lower.includes('the requested url was rejected')
  );
}

function validateUpstreamResponse(response: EgressResponse): void {
  const mediaType = normalizeMediaType(response.contentType);
  if (response.status !== 200) {
    if ((mediaType !== null && isHtmlMediaType(mediaType)) || isHtmlOrWafBody(response.body)) {
      throw new FxRateUpstreamFailure('html_waf_rejected', 'FX upstream returned HTML/WAF rejection page');
    }
    throw new FxRateUpstreamFailure('http_status', `FX upstream returned HTTP ${response.status}`);
  }
  if (response.truncated || response.body.byteLength > FX_RATE_MAX_RESPONSE_BYTES) {
    throw new FxRateUpstreamFailure('response_too_large', 'FX upstream response exceeded maximum byte limit');
  }
  if (mediaType !== null) {
    if (isHtmlMediaType(mediaType)) {
      throw new FxRateUpstreamFailure('html_waf_rejected', 'FX upstream returned HTML/WAF rejection page');
    }
    if (!isJsonMediaType(mediaType)) {
      throw new FxRateUpstreamFailure('non_json_content_type', 'FX upstream returned non-JSON content-type');
    }
  }
  if (isHtmlOrWafBody(response.body)) {
    throw new FxRateUpstreamFailure('html_waf_rejected', 'FX upstream returned HTML/WAF rejection page');
  }
}

function calculateBackoffMs(
  kind: FxRateUpstreamFailureKind,
  consecutiveFailures: number,
  config: FxRateBackoffConfig,
): number {
  const base =
    kind === 'html_waf_rejected' || kind === 'non_json_content_type'
      ? config.wafBaseMs
      : config.failureBaseMs;
  if (base <= 0 || config.maxMs <= 0) return 0;
  const exponent = Math.min(Math.max(0, consecutiveFailures - 1), 30);
  return Math.min(base * 2 ** exponent, config.maxMs);
}

function isFailureBackoffActive(
  failures: Map<FxRateSource, FxRateFailureState>,
  source: FxRateSource,
  nowMs: number,
): boolean {
  const state = failures.get(source);
  if (state === undefined) return false;
  if (nowMs < state.lastFailedAtMs) {
    failures.delete(source);
    return false;
  }
  return nowMs < state.retryAfterMs;
}

function recordUpstreamFailure(
  failures: Map<FxRateSource, FxRateFailureState>,
  source: FxRateSource,
  kind: FxRateUpstreamFailureKind,
  completedAtMs: number,
  config: FxRateBackoffConfig,
): void {
  const prev = failures.get(source);
  const consecutiveFailures =
    prev !== undefined && completedAtMs >= prev.lastFailedAtMs ? prev.consecutiveFailures + 1 : 1;
  const backoffMs = calculateBackoffMs(kind, consecutiveFailures, config);
  failures.set(source, {
    consecutiveFailures,
    lastFailedAtMs: completedAtMs,
    retryAfterMs: completedAtMs + backoffMs,
  });
}

function unavailableResult(
  cache: FxRateMemoryCache,
  source: FxRateSource,
  nowMs: number,
): FxRateFetchOutcome {
  const fallback = cache.get(source, nowMs);
  if (fallback !== null) {
    return {
      effectiveDate: fallback.entry.effectiveDate,
      fetchedAt: fallback.entry.fetchedAt,
      stale: true,
      unavailableReason: 'upstream_unavailable',
      rates: fallback.entry.rates,
    };
  }
  return {
    effectiveDate: null,
    fetchedAt: null,
    stale: true,
    unavailableReason: 'upstream_unavailable',
    rates: [],
  };
}

function parseSourcePayload(source: FxRateSource, bodyText: string): FxRateFeedResult {
  switch (source) {
    case 'vietcombank':
      return parseVietcombankJson(bodyText);
    case 'bidv':
      return parseBidvPayload(bodyText);
    case 'sbv':
      return parseSbvPayload(bodyText);
  }
}

function filterCurrencies(rates: readonly FxRateQuote[], currencies?: readonly string[]): FxRateQuote[] {
  if (!currencies || currencies.length === 0) return [...rates];
  const wanted = new Set<string>();
  for (const raw of currencies) {
    const normalized = normalizeCurrencyCode(raw);
    if (normalized !== null) wanted.add(normalized);
  }
  if (wanted.size === 0) return [];
  return rates.filter((quote) => wanted.has(quote.currency));
}

function isHubEnabled(override?: boolean): boolean {
  if (override !== undefined) return override;
  return process.env.FX_RATE_HUB_ENABLED !== 'false';
}

function canForceRefresh(params: FxRateLookupParams, cachedStoredAtMs: number | null, nowMs: number, cooldownMs: number): boolean {
  if (!params.forceRefresh) return false;
  if (params.actorRole !== undefined && !FX_RATE_FORCE_REFRESH_ROLES.includes(params.actorRole)) {
    return false;
  }
  if (cachedStoredAtMs !== null && nowMs - cachedStoredAtMs < cooldownMs) {
    return false;
  }
  return true;
}

export function buildFxRateEgressOptions(source: FxRateSource): EgressOptions {
  const endpoint = FX_RATE_ENDPOINTS[source];
  return {
    timeoutMs: FX_RATE_FETCH_TIMEOUT_MS,
    maxBytes: FX_RATE_MAX_RESPONSE_BYTES,
    overLimit: 'fail',
    httpsOnly: true,
    hostAllowed: (host: string) => host.toLowerCase() === endpoint.host,
    accept: endpoint.accept,
  };
}

export async function lookupFxRates(
  params: FxRateLookupParams,
  deps: FxRateHubDeps = {},
): Promise<FxRatesReferenceResult> {
  const cache = deps.cache ?? defaultCache;
  const fetcher = deps.fetcher ?? guardedRequest;
  const nowFn = deps.now ?? Date.now;
  const nowMs = nowFn();
  const cooldownMs = Math.max(0, deps.forceRefreshCooldownMs ?? FX_RATE_FORCE_REFRESH_COOLDOWN_MS);
  const maxBackoffMs = Math.max(0, deps.failureBackoffMaxMs ?? FX_RATE_FAILURE_BACKOFF_MAX_MS);
  const backoffConfig: FxRateBackoffConfig = {
    failureBaseMs: Math.min(Math.max(0, deps.failureBackoffBaseMs ?? FX_RATE_FAILURE_BACKOFF_BASE_MS), maxBackoffMs),
    wafBaseMs: Math.min(Math.max(0, deps.wafBackoffBaseMs ?? FX_RATE_WAF_BACKOFF_BASE_MS), maxBackoffMs),
    maxMs: maxBackoffMs,
  };
  const source = params.source;
  const cached = cache.get(source, nowMs);

  // Check hub kill switch BEFORE returning any fresh cache hit so disabling FX_RATE_HUB_ENABLED takes effect immediately.
  if (!isHubEnabled(deps.enabled)) {
    if (cached !== null) {
      return {
        source,
        effectiveDate: cached.entry.effectiveDate,
        fetchedAt: cached.entry.fetchedAt,
        stale: true,
        unavailableReason: 'disabled',
        rates: filterCurrencies(cached.entry.rates, params.currencies),
      };
    }
    return {
      source,
      effectiveDate: null,
      fetchedAt: null,
      stale: true,
      unavailableReason: 'disabled',
      rates: [],
    };
  }

  const shouldForceRefresh = canForceRefresh(params, cached ? cached.entry.storedAtMs : null, nowMs, cooldownMs);

  if (cached !== null && !cached.stale && !shouldForceRefresh) {
    return {
      source,
      effectiveDate: cached.entry.effectiveDate,
      fetchedAt: cached.entry.fetchedAt,
      stale: false,
      unavailableReason: null,
      rates: filterCurrencies(cached.entry.rates, params.currencies),
    };
  }

  const failures = failureMapFor(cache);
  if (isFailureBackoffActive(failures, source, nowMs)) {
    const outcome = unavailableResult(cache, source, nowMs);
    return {
      source,
      effectiveDate: outcome.effectiveDate,
      fetchedAt: outcome.fetchedAt,
      stale: outcome.stale,
      unavailableReason: outcome.unavailableReason,
      rates: filterCurrencies(outcome.rates, params.currencies),
    };
  }

  const inFlight = inFlightMapFor(cache);
  let pending = inFlight.get(source);
  if (pending === undefined) {
    const endpoint = FX_RATE_ENDPOINTS[source];
    const egressOptions = buildFxRateEgressOptions(source);
    pending = (async (): Promise<FxRateFetchOutcome> => {
      try {
        const response = await fetcher(
          endpoint.url,
          { method: 'GET', headers: { accept: endpoint.accept } },
          egressOptions,
        );
        validateUpstreamResponse(response);
        const parsed = parseSourcePayload(source, response.body.toString('utf8'));
        const completedAtMs = nowFn();
        const fetchedAt = new Date(completedAtMs).toISOString();
        failures.delete(source);
        cache.set(
          source,
          {
            source,
            effectiveDate: parsed.effectiveDate,
            fetchedAt,
            rates: parsed.rates,
          },
          completedAtMs,
        );
        return {
          effectiveDate: parsed.effectiveDate,
          fetchedAt,
          stale: false,
          unavailableReason: null,
          rates: parsed.rates,
        };
      } catch (error) {
        const failureKind: FxRateUpstreamFailureKind =
          error instanceof FxRateUpstreamFailure
            ? error.kind
            : error instanceof FxRateParseError
              ? 'parse_error'
              : 'network_error';
        const failedAtMs = nowFn();
        recordUpstreamFailure(failures, source, failureKind, failedAtMs, backoffConfig);
        return unavailableResult(cache, source, failedAtMs);
      } finally {
        inFlight.delete(source);
      }
    })();
    inFlight.set(source, pending);
  }

  const outcome = await pending;
  return {
    source,
    effectiveDate: outcome.effectiveDate,
    fetchedAt: outcome.fetchedAt,
    stale: outcome.stale,
    unavailableReason: outcome.unavailableReason,
    rates: filterCurrencies(outcome.rates, params.currencies),
  };
}
