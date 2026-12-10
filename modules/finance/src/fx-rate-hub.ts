// SPDX-License-Identifier: AGPL-3.0-only
// Multi-Bank & SBV FX Rate Lookup Hub service and read-only query finance.fx_rates.reference (#7912).
// Fetches public daily FX rates strictly from hardcoded allowlisted HTTPS endpoints via guardedRequest (zero user-supplied URLs),
// enforces 5s timeout and 512 KB response limit, and falls back gracefully to cached stale rates or an empty unavailable response offline.
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { defineQuery, guardedRequest, type EgressOptions, type EgressResponse, type GuardedRequest } from '@ludy/kernel-runtime';
import {
  FX_RATE_SOURCES,
  FxRateMemoryCache,
  normalizeCurrencyCode,
  parseBidvPayload,
  parseSbvPayload,
  parseVietcombankXml,
  type FxRateFeedResult,
  type FxRateQuote,
  type FxRateSource,
} from './domain/fx-rate-hub.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export const FX_RATE_FETCH_TIMEOUT_MS = 5_000;
export const FX_RATE_MAX_RESPONSE_BYTES = 512 * 1024;

export interface FxRateEndpoint {
  readonly url: string;
  readonly host: string;
  readonly accept: string;
}

// Compiled, immutable allowlist of official Vietnamese FX rate feeds. Tenant input never supplies or modifies URLs.
export const FX_RATE_ENDPOINTS: Readonly<Record<FxRateSource, FxRateEndpoint>> = {
  vietcombank: {
    url: 'https://portal.vietcombank.com.vn/Usercontrols/TVPortal.TyGia/pXML.aspx',
    host: 'portal.vietcombank.com.vn',
    accept: 'application/xml, text/xml',
  },
  bidv: {
    url: 'https://bidv.com.vn/ServicesBIDV/ExchangeDetailServlet',
    host: 'bidv.com.vn',
    accept: 'application/json',
  },
  sbv: {
    url: 'https://www.sbv.gov.vn/webcenter/portal/vi/menu/rm/tg',
    host: 'www.sbv.gov.vn',
    accept: 'application/json, text/html, application/xml',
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
  readonly rates: readonly FxRateQuote[];
}

export interface FxRateLookupParams {
  readonly source: FxRateSource;
  readonly currencies?: readonly string[];
  readonly forceRefresh?: boolean;
}

export interface FxRateHubDeps {
  readonly cache?: FxRateMemoryCache;
  readonly fetcher?: FxRateFetcher;
  readonly now?: () => number;
  readonly enabled?: boolean;
}

export const zFxRatesReferenceInput = z.object({
  source: z.enum(FX_RATE_SOURCES).default('vietcombank'),
  currencies: z.array(z.string().trim().min(3).max(3)).max(32).optional(),
  forceRefresh: z.boolean().optional(),
});

export type FxRatesReferenceInput = z.infer<typeof zFxRatesReferenceInput>;

const defaultCache = new FxRateMemoryCache();

function parseSourcePayload(source: FxRateSource, bodyText: string): FxRateFeedResult {
  switch (source) {
    case 'vietcombank':
      return parseVietcombankXml(bodyText);
    case 'bidv':
      return parseBidvPayload(bodyText);
    case 'sbv':
      return parseSbvPayload(bodyText);
  }
}

function filterCurrencies(rates: readonly FxRateQuote[], currencies?: readonly string[]): readonly FxRateQuote[] {
  if (!currencies || currencies.length === 0) return rates;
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
  const nowMs = (deps.now ?? Date.now)();
  const source = params.source;
  const cached = cache.get(source, nowMs);

  if (cached !== null && !cached.stale && !params.forceRefresh) {
    return {
      source,
      effectiveDate: cached.entry.effectiveDate,
      fetchedAt: cached.entry.fetchedAt,
      stale: false,
      unavailableReason: null,
      rates: filterCurrencies(cached.entry.rates, params.currencies),
    };
  }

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

  const endpoint = FX_RATE_ENDPOINTS[source];
  const egressOptions = buildFxRateEgressOptions(source);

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
    const fetchedAt = new Date(nowMs).toISOString();
    cache.set(
      source,
      {
        source,
        effectiveDate: parsed.effectiveDate,
        fetchedAt,
        rates: parsed.rates,
      },
      nowMs,
    );
    return {
      source,
      effectiveDate: parsed.effectiveDate,
      fetchedAt,
      stale: false,
      unavailableReason: null,
      rates: filterCurrencies(parsed.rates, params.currencies),
    };
  } catch {
    if (cached !== null) {
      return {
        source,
        effectiveDate: cached.entry.effectiveDate,
        fetchedAt: cached.entry.fetchedAt,
        stale: true,
        unavailableReason: 'upstream_unavailable',
        rates: filterCurrencies(cached.entry.rates, params.currencies),
      };
    }
    return {
      source,
      effectiveDate: null,
      fetchedAt: null,
      stale: true,
      unavailableReason: 'upstream_unavailable',
      rates: [],
    };
  }
}

export function createFxRatesReferenceQuery(deps: FxRateHubDeps = {}) {
  return defineQuery({
    name: 'finance.fx_rates.reference',
    input: zFxRatesReferenceInput,
    access: ALL,
    handler: (_ctx, input): Promise<FxRatesReferenceResult> =>
      lookupFxRates(
        {
          source: input.source,
          ...(input.currencies ? { currencies: input.currencies } : {}),
          ...(input.forceRefresh !== undefined ? { forceRefresh: input.forceRefresh } : {}),
        },
        deps,
      ),
  });
}

export const financeFxRatesReferenceQuery = createFxRatesReferenceQuery();
