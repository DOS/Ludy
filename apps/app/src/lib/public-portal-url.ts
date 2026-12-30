// SPDX-License-Identifier: AGPL-3.0-only
// Client-side resolver for optional unified public org subdomain URLs (<orgSlug>.<base>, #13922).
// Mirrors apps/app/src/lib/api-base.ts: both VITE_PUBLIC_SUBDOMAIN_BASE and VITE_PUBLIC_SUBDOMAIN_MAP
// are optional public build-time values (never secrets). When unset (the self-host `docker compose up`
// default), every share-link helper falls back to `<origin><fallbackPath>`.
import { buildPublicPortalUrl, normalizePublicSubdomainBase } from '@ludy/kernel-contract';

function parseStrictAppOrigin(raw: string): string {
  if (raw.includes('*')) {
    throw new Error('VITE_PUBLIC_SUBDOMAIN_MAP app origin lists exact origins; a wildcard is not accepted');
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`VITE_PUBLIC_SUBDOMAIN_MAP app origin "${raw}" is not a valid http(s) origin`);
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.origin !== raw || url.username !== '' || url.password !== '') {
    throw new Error(
      `VITE_PUBLIC_SUBDOMAIN_MAP app origin must be an origin only (scheme, host, optional port; no path, query, fragment, userinfo or trailing slash), not ${raw}`,
    );
  }
  return url.origin;
}

/**
 * Normalizes VITE_PUBLIC_SUBDOMAIN_BASE (for example "ludy.vn").
 * Returns null when unset or blank so self-hosted builds keep `/-/...` paths.
 * Throws on non-empty malformed values so build mistakes fail fast at load.
 */
export function parsePublicSubdomainBase(raw: string | undefined): string | null {
  const value = (raw ?? '').trim();
  if (value === '') return null;
  const normalized = normalizePublicSubdomainBase(value);
  if (normalized === null) {
    throw new Error(
      `VITE_PUBLIC_SUBDOMAIN_BASE must be a DNS suffix such as ludy.vn (no scheme, dot prefix/suffix, path, port, or wildcard), not ${value}`,
    );
  }
  return normalized;
}

/**
 * Parses comma-separated `<appOrigin>=<subdomainBase>` pairs (for example
 * `https://app.ludy.vn=ludy.vn,https://app.ludy.so=ludy.so`).
 * Returns an empty map when unset or blank; fails fast on malformed or duplicate entries.
 */
export function parsePublicSubdomainMap(raw: string | undefined): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  const value = (raw ?? '').trim();
  if (value === '') return map;
  for (const part of value.split(',')) {
    const entry = part.trim();
    if (entry === '') continue;
    const eq = entry.indexOf('=');
    if (eq <= 0 || eq !== entry.lastIndexOf('=') || eq === entry.length - 1) {
      throw new Error(`VITE_PUBLIC_SUBDOMAIN_MAP entry "${entry}" must be <appOrigin>=<subdomainBase>`);
    }
    const appOrigin = parseStrictAppOrigin(entry.slice(0, eq).trim());
    const rawBase = entry.slice(eq + 1).trim();
    const base = normalizePublicSubdomainBase(rawBase);
    if (base === null) {
      throw new Error(
        `VITE_PUBLIC_SUBDOMAIN_MAP subdomain base "${rawBase}" must be a DNS suffix such as ludy.vn (no scheme, dot prefix/suffix, path, port, or wildcard)`,
      );
    }
    if (map.has(appOrigin)) {
      throw new Error(`VITE_PUBLIC_SUBDOMAIN_MAP lists duplicate app origin ${appOrigin}`);
    }
    map.set(appOrigin, base);
  }
  return map;
}

const defaultBase = parsePublicSubdomainBase(import.meta.env['VITE_PUBLIC_SUBDOMAIN_BASE'] as string | undefined);
const subdomainMap = parsePublicSubdomainMap(import.meta.env['VITE_PUBLIC_SUBDOMAIN_MAP'] as string | undefined);

/**
 * Resolves the active public org subdomain DNS suffix for `pageOrigin`, preferring an exact entry
 * in VITE_PUBLIC_SUBDOMAIN_MAP before falling back to VITE_PUBLIC_SUBDOMAIN_BASE (or null).
 */
export function resolvePublicSubdomainBase(
  pageOrigin: string | undefined = typeof window !== 'undefined' ? window.location?.origin : undefined,
  fallbackBase: string | null = defaultBase,
  aliasMap: ReadonlyMap<string, string> = subdomainMap,
): string | null {
  if (pageOrigin !== undefined) {
    const cleanOrigin = pageOrigin.replace(/\/+$/, '');
    const mapped = aliasMap.get(cleanOrigin);
    if (mapped !== undefined) return mapped;
  }
  return fallbackBase;
}

export interface PublicPortalUrlInput {
  readonly origin: string;
  readonly orgSlug: string;
  readonly portalPath: string;
  readonly fallbackPath: string;
  readonly subdomainBase?: string | null | undefined;
}

/**
 * Formats a customer-facing portal URL using `buildPublicPortalUrl` from `@ludy/kernel-contract`.
 * When `subdomainBase` is omitted, resolves it from the active page origin / build env.
 */
export function publicPortalUrl(input: PublicPortalUrlInput): string {
  const subdomainBase =
    input.subdomainBase !== undefined
      ? input.subdomainBase
      : resolvePublicSubdomainBase(input.origin || undefined);
  return buildPublicPortalUrl({
    origin: input.origin,
    orgSlug: input.orgSlug,
    subdomainBase,
    portalPath: input.portalPath,
    fallbackPath: input.fallbackPath,
  });
}
