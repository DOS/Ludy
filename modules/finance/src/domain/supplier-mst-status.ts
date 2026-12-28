// SPDX-License-Identifier: AGPL-3.0-only
// Supplier MST operating-status validation, tenant+entity-scoped TTL cache, and lookup guard (Wave 32-1, #13399).
// Preserves 10-digit enterprise and 13-digit branch MSTs (XXXXXXXXXX-BBB), rejects 12-digit citizen IDs,
// preserves risky statuses across upstream outages, and emits `missing_source` / SUPPLIER_MST_STATUS_UNVERIFIED
// instead of fabricating 'active' when upstream status data is unavailable.
import { classifyMstOperatingStatus, isMstRiskStatus, type MstOperatingStatus } from '@ludy/kernel-contract';
import { parseTaxCode } from '@ludy/l10n-vn';

export const SUPPLIER_MST_STATUS_UNVERIFIED_CODE = 'SUPPLIER_MST_STATUS_UNVERIFIED';
export const DEFAULT_SUPPLIER_MST_HIT_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_SUPPLIER_MST_NOT_FOUND_TTL_MS = 60 * 60 * 1000;
export const DEFAULT_SUPPLIER_MST_CACHE_MAX_ENTRIES = 2_000;

export type SupplierMstStatusValue = MstOperatingStatus | 'not_found' | 'missing_source';

export interface SupplierMstScope {
  readonly orgId: string;
  readonly legalEntityId: string;
}

export type SupplierMstValidationResult =
  | {
      readonly valid: true;
      readonly canonicalMst: string;
      readonly kind: 'enterprise' | 'branch';
      readonly checksumValid: boolean | null;
    }
  | {
      readonly valid: false;
      readonly reason: 'empty' | 'individual_cccd_not_allowed' | 'invalid_format';
    };

export function validateSupplierMst(raw: string | null | undefined): SupplierMstValidationResult {
  if (!raw || raw.trim() === '') {
    return { valid: false, reason: 'empty' };
  }
  const parsed = parseTaxCode(raw);
  if (!parsed) {
    return { valid: false, reason: 'invalid_format' };
  }
  if (parsed.kind === 'individual') {
    return { valid: false, reason: 'individual_cccd_not_allowed' };
  }
  return {
    valid: true,
    canonicalMst: parsed.normalized,
    kind: parsed.kind,
    checksumValid: parsed.checksumValid,
  };
}

export function isRiskySupplierMstStatus(status: SupplierMstStatusValue): boolean {
  if (status === 'not_found') return true;
  if (status === 'missing_source') return false;
  return isMstRiskStatus(status);
}

export interface SupplierMstStatusRecord {
  readonly orgId: string;
  readonly legalEntityId: string;
  readonly canonicalMst: string;
  readonly status: SupplierMstStatusValue;
  readonly statusText: string | null;
  readonly source: string | null;
  readonly verified: boolean;
  readonly fetchedAtMs: number;
  readonly expiresAtMs: number;
  readonly stale: boolean;
  readonly preservedRiskyStatus: boolean;
  readonly warningCode: typeof SUPPLIER_MST_STATUS_UNVERIFIED_CODE | null;
}

export interface SupplierMstCacheOptions {
  readonly hitTtlMs?: number;
  readonly notFoundTtlMs?: number;
  readonly maxEntries?: number;
  readonly now?: () => number;
}

function cacheKey(scope: SupplierMstScope, canonicalMst: string): string {
  // JSON array serialization prevents delimiter collisions between orgId, legalEntityId, and MST.
  return JSON.stringify([scope.orgId.toLowerCase(), scope.legalEntityId.toLowerCase(), canonicalMst]);
}

export class SupplierMstStatusCache {
  private readonly hitTtlMs: number;
  private readonly notFoundTtlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, SupplierMstStatusRecord>();

  constructor(options: SupplierMstCacheOptions = {}) {
    this.hitTtlMs = options.hitTtlMs ?? DEFAULT_SUPPLIER_MST_HIT_TTL_MS;
    this.notFoundTtlMs = options.notFoundTtlMs ?? DEFAULT_SUPPLIER_MST_NOT_FOUND_TTL_MS;
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_SUPPLIER_MST_CACHE_MAX_ENTRIES);
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  get(scope: SupplierMstScope, canonicalMst: string): SupplierMstStatusRecord | null {
    const key = cacheKey(scope, canonicalMst);
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (this.now() >= entry.expiresAtMs) return null;
    return entry;
  }

  // Returns the raw cached record even past TTL so risky statuses survive upstream outages.
  getAny(scope: SupplierMstScope, canonicalMst: string): SupplierMstStatusRecord | null {
    return this.entries.get(cacheKey(scope, canonicalMst)) ?? null;
  }

  set(
    scope: SupplierMstScope,
    data: {
      readonly canonicalMst: string;
      readonly status: SupplierMstStatusValue;
      readonly statusText: string | null;
      readonly source: string | null;
    },
  ): SupplierMstStatusRecord {
    const key = cacheKey(scope, data.canonicalMst);
    const existing = this.entries.get(key);
    const nowMs = this.now();

    // Never cache `missing_source` or `unknown` over an existing risky entry; preserve risky status during outages.
    if (data.status === 'missing_source' || data.status === 'unknown') {
      if (existing && isRiskySupplierMstStatus(existing.status)) {
        const preserved: SupplierMstStatusRecord = {
          ...existing,
          stale: true,
          preservedRiskyStatus: true,
          warningCode: SUPPLIER_MST_STATUS_UNVERIFIED_CODE,
        };
        this.writeKey(key, preserved);
        return preserved;
      }
      return {
        orgId: scope.orgId,
        legalEntityId: scope.legalEntityId,
        canonicalMst: data.canonicalMst,
        status: 'missing_source',
        statusText: null,
        source: null,
        verified: false,
        fetchedAtMs: nowMs,
        expiresAtMs: nowMs,
        stale: false,
        preservedRiskyStatus: false,
        warningCode: SUPPLIER_MST_STATUS_UNVERIFIED_CODE,
      };
    }

    const ttlMs = data.status === 'not_found' ? this.notFoundTtlMs : this.hitTtlMs;
    const record: SupplierMstStatusRecord = {
      orgId: scope.orgId,
      legalEntityId: scope.legalEntityId,
      canonicalMst: data.canonicalMst,
      status: data.status,
      statusText: data.statusText,
      source: data.source,
      verified: data.status !== 'unknown',
      fetchedAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
      stale: false,
      preservedRiskyStatus: false,
      warningCode: data.status === 'unknown' ? SUPPLIER_MST_STATUS_UNVERIFIED_CODE : null,
    };
    this.writeKey(key, record);
    return record;
  }

  preserveOnOutage(scope: SupplierMstScope, canonicalMst: string): SupplierMstStatusRecord {
    const existing = this.getAny(scope, canonicalMst);
    if (existing && isRiskySupplierMstStatus(existing.status)) {
      const preserved: SupplierMstStatusRecord = {
        ...existing,
        stale: true,
        preservedRiskyStatus: true,
        warningCode: SUPPLIER_MST_STATUS_UNVERIFIED_CODE,
      };
      this.writeKey(cacheKey(scope, canonicalMst), preserved);
      return preserved;
    }
    const nowMs = this.now();
    return {
      orgId: scope.orgId,
      legalEntityId: scope.legalEntityId,
      canonicalMst,
      status: 'missing_source',
      statusText: null,
      source: null,
      verified: false,
      fetchedAtMs: nowMs,
      expiresAtMs: nowMs,
      stale: false,
      preservedRiskyStatus: false,
      warningCode: SUPPLIER_MST_STATUS_UNVERIFIED_CODE,
    };
  }

  private writeKey(key: string, record: SupplierMstStatusRecord): void {
    this.entries.delete(key);
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
    this.entries.set(key, record);
  }
}

export interface SupplierMstUpstreamResponse {
  readonly found: boolean;
  readonly statusText: string | null;
  readonly source: string | null;
}

export interface SupplierMstLookupDeps {
  readonly cache: SupplierMstStatusCache;
  readonly fetchStatus?: ((canonicalMst: string) => Promise<SupplierMstUpstreamResponse>) | null | undefined;
}

export type SupplierMstLookupOutcome =
  | {
      readonly ok: true;
      readonly cached: boolean;
      readonly record: SupplierMstStatusRecord;
    }
  | {
      readonly ok: false;
      readonly reason: 'empty' | 'individual_cccd_not_allowed' | 'invalid_format';
      readonly warningCode: typeof SUPPLIER_MST_STATUS_UNVERIFIED_CODE;
    };

// Resolves a supplier MST operating status scoped strictly by (orgId, legalEntityId, canonicalMst).
// Never fabricates 'active' on outage or unclassifiable response, and preserves cached risky statuses on outage.
export async function lookupSupplierMstStatus(
  scope: SupplierMstScope,
  rawMst: string | null | undefined,
  deps: SupplierMstLookupDeps,
): Promise<SupplierMstLookupOutcome> {
  const validated = validateSupplierMst(rawMst);
  if (!validated.valid) {
    return {
      ok: false,
      reason: validated.reason,
      warningCode: SUPPLIER_MST_STATUS_UNVERIFIED_CODE,
    };
  }

  const cached = deps.cache.get(scope, validated.canonicalMst);
  if (cached) {
    return { ok: true, cached: true, record: cached };
  }

  if (!deps.fetchStatus) {
    return {
      ok: true,
      cached: false,
      record: deps.cache.preserveOnOutage(scope, validated.canonicalMst),
    };
  }

  let upstream: SupplierMstUpstreamResponse;
  try {
    upstream = await deps.fetchStatus(validated.canonicalMst);
  } catch {
    return {
      ok: true,
      cached: false,
      record: deps.cache.preserveOnOutage(scope, validated.canonicalMst),
    };
  }

  if (!upstream.found) {
    return {
      ok: true,
      cached: false,
      record: deps.cache.set(scope, {
        canonicalMst: validated.canonicalMst,
        status: 'not_found',
        statusText: null,
        source: upstream.source,
      }),
    };
  }

  const classified = classifyMstOperatingStatus(upstream.statusText);
  if (classified === 'unknown') {
    // Do not fabricate 'active' when upstream returned an empty or unrecognizable status text.
    return {
      ok: true,
      cached: false,
      record: deps.cache.preserveOnOutage(scope, validated.canonicalMst),
    };
  }

  return {
    ok: true,
    cached: false,
    record: deps.cache.set(scope, {
      canonicalMst: validated.canonicalMst,
      status: classified,
      statusText: upstream.statusText,
      source: upstream.source,
    }),
  };
}
