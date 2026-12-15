// SPDX-License-Identifier: AGPL-3.0-only
// Bounded out-of-transaction email MX hygiene checker (Issue #9083, Slice E2):
// - Follows packages/mail/src/dns.ts Resolver pattern with strict public-domain validation,
//   explicit timeout bound, rate limiting, and non-PII domain cache (0 HTTP requests, 0 DB I/O).
import { Resolver } from 'node:dns/promises';
import type { MxHealthStatus } from '@ludy/kernel-contract';
import { RateLimiter } from './rate-limit.ts';

export const MX_CHECK_TIMEOUT_MS = 2_500;
const MX_CACHE_TTL_MS = 5 * 60 * 1000;
const MX_CACHE_MAX_ENTRIES = 1_000;

const NO_MX_RECORD_CODES = new Set(['ENODATA', 'ENOTFOUND', 'NXDOMAIN']);
const SYNTHETIC_SKIP_TLDS = ['.test', '.example'] as const;
const SYNTHETIC_SKIP_EXACT = new Set(['example.com', 'example.org', 'example.net']);

export interface MxExchangeRecord {
  exchange: string;
  priority: number;
}

export type MxResolveFn = (domain: string) => Promise<MxExchangeRecord[]>;

export interface MxCheckerOptions {
  resolveMx?: MxResolveFn;
  timeoutMs?: number;
  now?: () => number;
  perUserPerMinute?: number;
  perOrgPerMinute?: number;
  servers?: readonly string[];
}

export interface MxHealthChecker {
  checkDomain(domain: string, actor: { orgId: string; userId: string }): Promise<MxHealthStatus>;
}

function isPrivateOrReservedMxDomain(hostname: string): boolean {
  const host = hostname.replace(/\.+$/, '').toLowerCase();
  if (!host || host.length > 253) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.arpa') ||
    host.endsWith('.lan') ||
    host.endsWith('.corp') ||
    host.endsWith('.intranet')
  ) {
    return true;
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':')) return true;
  if (!host.includes('.')) return true;
  return !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host);
}

/** Validates and converts an email domain to lowercase ASCII punycode, rejecting internal/invalid hosts. */
export function normalizePublicMxDomain(rawDomain: string): string | null {
  const trimmed = rawDomain.trim().replace(/\.+$/, '');
  if (!trimmed || trimmed.length > 253 || /[\s\p{Cc}/\\@:?#]/u.test(trimmed)) return null;
  let asciiHost: string;
  try {
    asciiHost = new URL(`https://${trimmed}`).hostname.replace(/\.+$/, '').toLowerCase();
  } catch {
    return null;
  }
  if (isPrivateOrReservedMxDomain(asciiHost)) return null;
  return asciiHost;
}

function isSyntheticTestDomain(asciiDomain: string): boolean {
  if (SYNTHETIC_SKIP_EXACT.has(asciiDomain)) return true;
  return SYNTHETIC_SKIP_TLDS.some((tld) => asciiDomain.endsWith(tld));
}

export function createMxHealthChecker(options: MxCheckerOptions = {}): MxHealthChecker {
  const timeoutMs = options.timeoutMs ?? MX_CHECK_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const perUser = new RateLimiter({ perMinute: options.perUserPerMinute ?? 60, maxKeys: 10_000, now });
  const perOrg = new RateLimiter({ perMinute: options.perOrgPerMinute ?? 200, maxKeys: 5_000, now });
  const cache = new Map<string, { status: MxHealthStatus; expiresAt: number }>();

  let resolver: Resolver | null = null;
  const resolveMx: MxResolveFn =
    options.resolveMx ??
    ((domain: string) => {
      if (!resolver) {
        resolver = new Resolver({ timeout: timeoutMs, tries: 1 });
        if (options.servers) resolver.setServers([...options.servers]);
      }
      return resolver.resolveMx(domain);
    });

  return {
    async checkDomain(rawDomain: string, actor: { orgId: string; userId: string }): Promise<MxHealthStatus> {
      const asciiDomain = normalizePublicMxDomain(rawDomain);
      if (!asciiDomain) return 'invalid_domain';
      if (asciiDomain === 'invalid' || asciiDomain.endsWith('.invalid')) return 'invalid_domain';
      if (!options.resolveMx && isSyntheticTestDomain(asciiDomain)) {
        return 'unchecked';
      }

      const ts = now();
      const cached = cache.get(asciiDomain);
      if (cached && cached.expiresAt > ts) {
        return cached.status;
      }
      if (cached) cache.delete(asciiDomain);

      if (!perUser.take(`${actor.orgId}:${actor.userId}`).allowed || !perOrg.take(actor.orgId).allowed) {
        return 'unavailable';
      }

      let status: MxHealthStatus;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const records = await Promise.race([
          resolveMx(asciiDomain),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              const err = new Error('MX lookup timeout');
              (err as { code?: string }).code = 'ETIMEOUT';
              reject(err);
            }, timeoutMs);
          }),
        ]);
        const hasValidExchange = records.some((r) => {
          if (typeof r.exchange !== 'string') return false;
          const exchange = r.exchange.trim();
          return exchange !== '' && exchange !== '.';
        });
        status = hasValidExchange ? 'valid' : 'no_mx';
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        status = typeof code === 'string' && NO_MX_RECORD_CODES.has(code) ? 'no_mx' : 'unavailable';
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }

      if (status !== 'unavailable') {
        if (cache.size >= MX_CACHE_MAX_ENTRIES) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        cache.set(asciiDomain, { status, expiresAt: ts + MX_CACHE_TTL_MS });
      }
      return status;
    },
  };
}
