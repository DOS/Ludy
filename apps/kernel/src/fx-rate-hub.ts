// SPDX-License-Identifier: AGPL-3.0-only
// Multi-Bank & SBV FX Rate Lookup Hub network adapter (#7912, kept in apps/kernel per #1653 job-egress invariant).
// Fetches public daily JSON FX rates strictly from hardcoded allowlisted HTTPS endpoints via guardedRequest (zero user-supplied URLs),
// enforces 5s timeout and 512 KB response limit, coalesces concurrent upstream fetches per source, enforces a 60s cooldown and
// role guard on forceRefresh, and falls back gracefully to cached stale rates or an empty unavailable response offline.
// Callers invoke lookupFxRates strictly outside any PostgreSQL transaction (see apps/kernel/src/rpc.ts financeFxRates.reference).
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { guardedRequest, type EgressOptions, type EgressResponse, type GuardedRequest } from '@ludy/kernel-runtime';
import {
  FX_RATE_SOURCES,
  FxRateMemoryCache,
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

export interface FxRateEndpoint {
  readonly url: string;
  readonly host: string;
  readonly accept: string;
}

// Compiled, immutable allowlist of official Vietnamese JSON FX rate feeds. Tenant input never supplies or modifies URLs.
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
}

export const zFxRatesReferenceInput = z.object({
  source: z.enum(FX_RATE_SOURCES).default('vietcombank'),
  currencies: z.array(z.string().trim().min(3).max(3)).max(32).optional(),
  forceRefresh: z.boolean().optional(),
});

export type FxRatesReferenceInput = z.infer<typeof zFxRatesReferenceInput>;

interface FxRateFetchOutcome {
  readonly effectiveDate: string | null;
  readonly fetchedAt: string | null;
  readonly stale: boolean;
  readonly unavailableReason: FxRateUnavailableReason;
  readonly rates: readonly FxRateQuote[];
}

const defaultCache = new FxRateMemoryCache();
const inFlightByCache = new WeakMap<FxRateMemoryCache, Map<FxRateSource, Promise<FxRateFetchOutcome>>>();

function inFlightMapFor(cache: FxRateMemoryCache): Map<FxRateSource, Promise<FxRateFetchOutcome>> {
  let map = inFlightByCache.get(cache);
  if (map === undefined) {
    map = new Map<FxRateSource, Promise<FxRateFetchOutcome>>();
    inFlightByCache.set(cache, map);
  }
  return map;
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
        if (response.status !== 200) {
          throw new Error(`FX upstream HTTP ${response.status}`);
        }
        if (response.truncated || response.body.byteLength > FX_RATE_MAX_RESPONSE_BYTES) {
          throw new Error('FX upstream response exceeded maximum byte limit');
        }
        const parsed = parseSourcePayload(source, response.body.toString('utf8'));
        const completedAtMs = nowFn();
        const fetchedAt = new Date(completedAtMs).toISOString();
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
      } catch {
        const fallback = cache.get(source, nowFn());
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
