// SPDX-License-Identifier: AGPL-3.0-only
// Client-side resolver for optional unified public org subdomain URLs (<orgSlug>.<base>, #13922).
// Mirrors apps/app/src/lib/api-base.ts: both VITE_PUBLIC_SUBDOMAIN_BASE and VITE_PUBLIC_SUBDOMAIN_MAP
// are optional public build-time values (never secrets). When unset (the self-host `docker compose up`
// default), every share-link helper falls back to `<origin><fallbackPath>` and the router rewrite is a no-op.
import {
  buildPublicPortalUrl,
  mapOrgSubdomainPath,
  normalizePublicSubdomainBase,
  parseOrgSubdomainHost,
  type ParsedOrgSubdomainHost,
} from '@ludy/kernel-contract';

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
 * Collects all configured public org subdomain DNS suffixes (canonical fallback base first, then map values).
 */
export function configuredPublicSubdomainBases(
  fallbackBase: string | null = defaultBase,
  aliasMap: ReadonlyMap<string, string> = subdomainMap,
): readonly string[] {
  const bases: string[] = [];
  if (fallbackBase !== null && !bases.includes(fallbackBase)) bases.push(fallbackBase);
  for (const mapped of aliasMap.values()) {
    if (!bases.includes(mapped)) bases.push(mapped);
  }
  return bases;
}

/**
 * Resolves the active public org subdomain DNS suffix for `pageOrigin`, preferring an exact entry
 * in VITE_PUBLIC_SUBDOMAIN_MAP before falling back to VITE_PUBLIC_SUBDOMAIN_BASE (or null).
 * An explicit empty string `''` is respected and never falls back to `window.location.origin`.
 */
export function resolvePublicSubdomainBase(
  pageOrigin: string | undefined = typeof window !== 'undefined' ? window.location?.origin : undefined,
  fallbackBase: string | null = defaultBase,
  aliasMap: ReadonlyMap<string, string> = subdomainMap,
): string | null {
  if (pageOrigin !== undefined && pageOrigin !== '') {
    const cleanOrigin = pageOrigin.replace(/\/+$/, '');
    const mapped = aliasMap.get(cleanOrigin);
    if (mapped !== undefined) return mapped;
  }
  return fallbackBase;
}

/**
 * Parses `pageOrigin` against all configured public org subdomain suffixes.
 * Returns `{ orgSlug, base }` only when the origin is a valid http(s) origin with no port/userinfo
 * whose host is a single-label non-reserved org subdomain under a configured suffix.
 */
export function resolveActiveOrgSubdomain(
  pageOrigin: string | undefined = typeof window !== 'undefined' ? window.location?.origin : undefined,
  fallbackBase: string | null = defaultBase,
  aliasMap: ReadonlyMap<string, string> = subdomainMap,
): ParsedOrgSubdomainHost | null {
  if (!pageOrigin) return null;
  const bases = configuredPublicSubdomainBases(fallbackBase, aliasMap);
  if (bases.length === 0) return null;
  let url: URL;
  try {
    url = new URL(pageOrigin);
  } catch {
    return null;
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username !== '' || url.password !== '') {
    return null;
  }
  // Registered app origins (for example https://app.ludy.vn, https://beta-app.ludy.vn) are never customer org subdomains (#13922).
  if (aliasMap.has(url.origin)) return null;
  return parseOrgSubdomainHost(url.host, bases);
}

/**
 * Resolves the canonical workspace `APP_URL` origin matching an active org subdomain host via reverse
 * lookup in `VITE_PUBLIC_SUBDOMAIN_MAP` (for example `https://acme.ludy.so` -> `https://app.ludy.so`).
 * Returns `null` when not on a configured org subdomain or when no exact `<appOrigin>=<base>` entry exists.
 */
export function resolveAppOriginForOrgSubdomain(
  pageOrigin: string | undefined = typeof window !== 'undefined' ? window.location?.origin : undefined,
  fallbackBase: string | null = defaultBase,
  aliasMap: ReadonlyMap<string, string> = subdomainMap,
): string | null {
  const active = resolveActiveOrgSubdomain(pageOrigin, fallbackBase, aliasMap);
  if (!active) return null;
  for (const [appOrigin, base] of aliasMap.entries()) {
    if (base === active.base) return appOrigin;
  }
  return null;
}

/**
 * Maps a pretty subdomain pathname (for example `/help/bao-hanh` or `/book/tu-van`) to its internal
 * SPA pathname (`/-/help/<orgSlug>/bao-hanh` or `/-/b/<orgSlug>/tu-van`) when `pageOrigin` is a valid
 * configured org subdomain, so `initialChunksForPath()` loads public locale chunks instead of `core`.
 */
export function resolveSubdomainInternalPathname(
  pathname: string,
  pageOrigin: string | undefined = typeof window !== 'undefined' ? window.location?.origin : undefined,
  fallbackBase: string | null = defaultBase,
  aliasMap: ReadonlyMap<string, string> = subdomainMap,
): string {
  const active = resolveActiveOrgSubdomain(pageOrigin, fallbackBase, aliasMap);
  if (!active) return pathname;
  const mapped = mapOrgSubdomainPath(active.orgSlug, pathname);
  if (!mapped || mapped.kind !== 'spa') return pathname;
  return mapped.targetPath;
}

function toPrettyOrgSubdomainPath(orgSlug: string, internalPathname: string): string | null {
  const clean =
    internalPathname.length > 1 && internalPathname.endsWith('/')
      ? internalPathname.slice(0, -1)
      : internalPathname;
  const roadmapPrefix = `/-/roadmap/${orgSlug}/`;
  const bookingPrefix = `/-/b/${orgSlug}/`;
  const careersPath = `/careers/${orgSlug}`;
  const helpPath = `/-/help/${orgSlug}`;
  const helpPrefix = `/-/help/${orgSlug}/`;
  const signHubPath = `/-/sign/p/${orgSlug}`;

  let candidate: string | null = null;
  if (clean.startsWith(roadmapPrefix)) {
    candidate = `/roadmap/${clean.slice(roadmapPrefix.length)}`;
  } else if (clean.startsWith(bookingPrefix)) {
    candidate = `/book/${clean.slice(bookingPrefix.length)}`;
  } else if (clean === careersPath) {
    candidate = '/careers';
  } else if (clean === helpPath) {
    candidate = '/help';
  } else if (clean.startsWith(helpPrefix)) {
    candidate = `/help/${clean.slice(helpPrefix.length)}`;
  } else if (clean === signHubPath) {
    candidate = '/sign';
  }
  if (!candidate) return null;
  const roundTrip = mapOrgSubdomainPath(orgSlug, candidate);
  return roundTrip && roundTrip.kind === 'spa' && roundTrip.targetPath === clean ? candidate : null;
}

/**
 * TanStack Router `rewrite` adapter for `<orgSlug>.<base>` origins (#13922).
 * Translates pretty browser paths (`/roadmap/<board>`, `/book/<type>`, `/careers`, `/help`, `/help/<article>`, `/sign`)
 * to existing internal routes on input and back to pretty paths on output, preserving query strings and `#` fragments.
 * `/sign` is rewritten only when `VITE_PUBLIC_SUBDOMAIN_MAP` names the matching `APP_URL` for signing-ceremony handoff.
 * Returns `undefined` on non-subdomain origins (and when env vars are unset).
 */
export function createPublicSubdomainRewrite(
  fallbackBase: string | null = defaultBase,
  aliasMap: ReadonlyMap<string, string> = subdomainMap,
): {
  input: ({ url }: { url: URL }) => URL | undefined;
  output: ({ url }: { url: URL }) => URL | undefined;
} {
  return {
    input: ({ url }) => {
      const active = resolveActiveOrgSubdomain(url.origin, fallbackBase, aliasMap);
      if (!active) return undefined;
      const mapped = mapOrgSubdomainPath(active.orgSlug, url.pathname);
      if (!mapped || mapped.kind !== 'spa' || mapped.defaultRoadmapBoard) return undefined;
      if (
        mapped.targetPath === `/-/sign/p/${active.orgSlug}` &&
        resolveAppOriginForOrgSubdomain(url.origin, fallbackBase, aliasMap) === null
      ) {
        return undefined;
      }
      const next = new URL(url.href);
      next.pathname = mapped.targetPath;
      return next;
    },
    output: ({ url }) => {
      const active = resolveActiveOrgSubdomain(url.origin, fallbackBase, aliasMap);
      if (!active) return undefined;
      const pretty = toPrettyOrgSubdomainPath(active.orgSlug, url.pathname);
      if (!pretty) return undefined;
      if (
        pretty === '/sign' &&
        resolveAppOriginForOrgSubdomain(url.origin, fallbackBase, aliasMap) === null
      ) {
        return undefined;
      }
      const next = new URL(url.href);
      next.pathname = pretty;
      return next;
    },
  };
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
 * When `subdomainBase` is omitted, resolves it from `input.origin` (passing `''` skips origin-map lookup).
 */
export function publicPortalUrl(input: PublicPortalUrlInput): string {
  const subdomainBase =
    input.subdomainBase !== undefined
      ? input.subdomainBase
      : resolvePublicSubdomainBase(input.origin);
  return buildPublicPortalUrl({
    origin: input.origin,
    orgSlug: input.orgSlug,
    subdomainBase,
    portalPath: input.portalPath,
    fallbackPath: input.fallbackPath,
  });
}
