// SPDX-License-Identifier: AGPL-3.0-only
// Short-lived server-side cache with in-flight deduplication for Month-End Hub period reports (#8356).
// Eliminates redundant double-scans of tax_risk_audit.period and managerial_pnl.period when
// financeMonthEnd.crossAudit, financeMonthEnd.managerialPnl, and financeMonthEnd.summary run together
// on page load, without trusting any client-supplied money figures.
// Every entry is strictly scoped by (kind, orgId, userId, legalEntityId, month) so cross-tenant
// and cross-member legal-entity boundaries are never bypassed.

export type MonthEndReportKind = 'tax_risk_audit' | 'managerial_pnl' | 'tax_calendar_hub';

export interface MonthEndReportCacheKey {
  kind: MonthEndReportKind;
  orgId: string;
  userId: string;
  legalEntityId: string | null | undefined;
  month: string;
  topLimit?: number | undefined;
}

export interface MonthEndReportCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

export const MONTH_END_REPORT_CACHE_TTL_MS = 15_000;
export const MONTH_END_REPORT_CACHE_MAX_ENTRIES = 200;

export class MonthEndReportCache {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, { value: unknown; expiresAt: number }>();
  private readonly inflight = new Map<string, Promise<unknown>>();
  private generation = 0;

  constructor(options: MonthEndReportCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? MONTH_END_REPORT_CACHE_TTL_MS;
    this.maxEntries = options.maxEntries ?? MONTH_END_REPORT_CACHE_MAX_ENTRIES;
    this.now = options.now ?? Date.now;
  }

  private buildKey(key: MonthEndReportCacheKey): string {
    return `${key.kind}\0${key.orgId}\0${key.userId}\0${key.legalEntityId ?? ''}\0${key.month}\0${key.topLimit ?? ''}`;
  }

  async getOrCompute<T>(
    key: MonthEndReportCacheKey,
    compute: () => Promise<T>,
    verifyAccess?: () => Promise<unknown>,
  ): Promise<T> {
    const cacheKey = this.buildKey(key);
    const currentTime = this.now();
    const cached = this.entries.get(cacheKey);
    if (cached !== undefined) {
      if (cached.expiresAt > currentTime) {
        if (verifyAccess) await verifyAccess();
        return cached.value as T;
      }
      this.entries.delete(cacheKey);
    }

    const pending = this.inflight.get(cacheKey);
    if (pending !== undefined) {
      if (verifyAccess) await verifyAccess();
      return pending as Promise<T>;
    }

    const gen = this.generation;
    let promise: Promise<T> | undefined;
    promise = (async () => {
      try {
        const value = await compute();
        if (this.generation === gen) {
          const resolvedAt = this.now();
          this.pruneExpired(resolvedAt);
          if (this.entries.size >= this.maxEntries && !this.entries.has(cacheKey)) {
            const oldest = this.entries.keys().next().value;
            if (oldest !== undefined) {
              this.entries.delete(oldest);
            }
          }
          this.entries.set(cacheKey, { value, expiresAt: resolvedAt + this.ttlMs });
        }
        return value;
      } finally {
        if (this.inflight.get(cacheKey) === promise) {
          this.inflight.delete(cacheKey);
        }
      }
    })();

    this.inflight.set(cacheKey, promise);
    return promise;
  }

  invalidate(orgId: string, month?: string, legalEntityId?: string): void {
    this.generation += 1;
    const matches = (k: string): boolean => {
      const [kind, keyOrgId, , keyLegalEntityId, keyMonth] = k.split('\0');
      if (keyOrgId !== orgId) return false;
      if (legalEntityId !== undefined && keyLegalEntityId !== '' && keyLegalEntityId !== legalEntityId) {
        return false;
      }
      return month === undefined || keyMonth === month || kind === 'tax_calendar_hub';
    };
    for (const k of this.entries.keys()) {
      if (matches(k)) {
        this.entries.delete(k);
      }
    }
    for (const k of this.inflight.keys()) {
      if (matches(k)) {
        this.inflight.delete(k);
      }
    }
  }

  clear(): void {
    this.generation += 1;
    this.entries.clear();
    this.inflight.clear();
  }

  private pruneExpired(currentTime: number): void {
    for (const [k, entry] of this.entries) {
      if (entry.expiresAt <= currentTime) {
        this.entries.delete(k);
      }
    }
  }
}
