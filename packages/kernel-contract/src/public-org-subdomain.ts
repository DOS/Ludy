// SPDX-License-Identifier: AGPL-3.0-only
// Pure shared helpers for unified public org subdomains (<orgSlug>.<base>, #13922, docs/plan/public-org-subdomain.md).
// Zero Node-only dependencies so the kernel, edge workers, and browser SPA share one strict parser and URL builder.
import { isReservedOrgSlug, isValidOrgSlugFormat, normalizeOrgSlug } from './org-slug.ts';
import { ROADMAP_SLUG_PATTERN } from './projects-roadmap.ts';

/**
 * Sentinel board slug passed internally to resolve an org's default enabled public roadmap board.
 * Guaranteed never to collide with a real board slug because roadmap_board.slug matches ROADMAP_SLUG_PATTERN.
 */
export const ROADMAP_DEFAULT_BOARD_SENTINEL = '-' as const;

export const PUBLIC_SUBDOMAIN_MAX_LENGTH = 253;

// Blocks whitespace, control/format characters, schemes, ports, IPv6 brackets, paths, queries, fragments, userinfo, and list separators.
const HOST_FORBIDDEN_RE = /[\s/\\@?#,:[\]*]|\p{Cc}|\p{Cf}/u;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ALL_NUMERIC_LABEL_RE = /^\d+$/;
const UNSAFE_PATH_RE = /[\s\\?#]|\p{Cc}|\p{Cf}|%(?:2f|5c|2e)/iu;
const UNSAFE_URL_PATH_RE = /[\s\\]|\p{Cc}|\p{Cf}/u;
const BOOKING_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HELP_ARTICLE_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const UUID_SEGMENT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_ASSET_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

const ROADMAP_API_PREFIX = '/api/projects/public-roadmap/';
const BOOKING_API_PREFIX = '/api/booking/';
const CAREERS_API_PREFIX = '/api/hr/careers/';
const HELP_CENTER_API_PREFIX = '/api/help-center/';
const SIGN_PUBLIC_HUB_API_PREFIX = '/api/sign/public-hub/';

const ROADMAP_API_ACTIONS = new Set(['otp/request', 'otp/verify', 'ideas', 'votes']);

export interface ParsedOrgSubdomainHost {
  readonly orgSlug: string;
  readonly base: string;
}

export interface OrgSubdomainRewrite {
  readonly kind: 'spa' | 'api' | 'asset';
  readonly targetPath: string;
  readonly defaultRoadmapBoard?: true;
}

export interface BuildPublicPortalUrlInput {
  readonly origin: string;
  readonly orgSlug: string;
  readonly subdomainBase: string | null | undefined;
  readonly portalPath: string;
  readonly fallbackPath: string;
}

/**
 * Validates and normalizes a DNS base suffix (for example "ludy.vn" or "ludy.so").
 * Rejects schemes, leading/trailing dots, wildcards, ports, paths, queries, fragments, whitespace,
 * single-label hosts, and numeric-only TLDs (IPv4 literals).
 */
export function normalizePublicSubdomainBase(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  if (raw.length === 0 || raw.length > PUBLIC_SUBDOMAIN_MAX_LENGTH) return null;
  if (HOST_FORBIDDEN_RE.test(raw)) return null;
  if (raw.startsWith('.') || raw.endsWith('.') || raw.includes('..')) return null;
  const lower = raw.toLowerCase();
  const labels = lower.split('.');
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (!DNS_LABEL_RE.test(label)) return null;
  }
  const tld = labels[labels.length - 1] ?? '';
  if (ALL_NUMERIC_LABEL_RE.test(tld)) return null;
  return lower;
}

export function isValidPublicSubdomainBase(raw: string | null | undefined): boolean {
  return normalizePublicSubdomainBase(raw) !== null;
}

/**
 * Strictly parses an authoritative single-label org subdomain host against configured base suffixes.
 * Rejects nested subdomains (a.b.ludy.vn), ports, whitespace, trailing dots, forbidden host chars,
 * punycode / double hyphens (xn--), and reserved system slugs.
 * Callers must pass the authoritative hostname (never untrusted X-Forwarded-Host headers).
 */
export function parseOrgSubdomainHost(
  host: string | null | undefined,
  bases: readonly string[],
): ParsedOrgSubdomainHost | null {
  if (typeof host !== 'string' || bases.length === 0) return null;
  if (host.length === 0 || host.length > PUBLIC_SUBDOMAIN_MAX_LENGTH) return null;
  if (HOST_FORBIDDEN_RE.test(host)) return null;
  if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) return null;

  const normalizedBases: string[] = [];
  for (const rawBase of bases) {
    const base = normalizePublicSubdomainBase(rawBase);
    if (base && !normalizedBases.includes(base)) normalizedBases.push(base);
  }
  // Match longest (most specific) suffix first so nested base aliases like portal.ludy.vn are not shadowed by ludy.vn.
  normalizedBases.sort((a, b) => b.length - a.length);

  const lower = host.toLowerCase();
  if (normalizedBases.includes(lower)) return null;
  for (const base of normalizedBases) {
    const suffix = `.${base}`;
    if (!lower.endsWith(suffix)) continue;
    const label = lower.slice(0, -suffix.length);
    if (label.length === 0 || label.includes('.')) continue;
    if (!isValidOrgSlugFormat(label)) return null;
    if (isReservedOrgSlug(label)) return null;
    return { orgSlug: label, base };
  }
  return null;
}

function isSafePathname(pathname: string): boolean {
  if (typeof pathname !== 'string' || pathname.length === 0) return false;
  if (!pathname.startsWith('/') || pathname.startsWith('//')) return false;
  if (pathname.includes('//') || UNSAFE_PATH_RE.test(pathname)) return false;
  const segments = pathname.split('/');
  for (const seg of segments) {
    if (seg === '.' || seg === '..') return false;
  }
  return true;
}

function isValidBoundOrgSlug(orgSlug: string): boolean {
  if (typeof orgSlug !== 'string') return false;
  return (
    orgSlug === normalizeOrgSlug(orgSlug) &&
    isValidOrgSlugFormat(orgSlug) &&
    !isReservedOrgSlug(orgSlug)
  );
}

function stripSingleTrailingSlash(pathname: string): string {
  return pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
}

function mapAllowlistedApiPath(orgSlug: string, pathname: string): OrgSubdomainRewrite | null {
  // Public zero-tenant-data SPA bootstrap config required by bootApp() on every origin.
  if (pathname === '/api/config') {
    return { kind: 'api', targetPath: '/api/config' };
  }

  if (pathname.startsWith(ROADMAP_API_PREFIX)) {
    const rest = pathname.slice(ROADMAP_API_PREFIX.length);
    const parts = rest.split('/');
    if (parts[0] !== orgSlug) return null;
    const boardSlug = parts[1];
    if (!boardSlug || (!ROADMAP_SLUG_PATTERN.test(boardSlug) && boardSlug !== ROADMAP_DEFAULT_BOARD_SENTINEL)) {
      return null;
    }
    if (parts.length === 2) {
      return { kind: 'api', targetPath: pathname };
    }
    // Mutations must always name a concrete board slug, never the default-board sentinel.
    if (boardSlug === ROADMAP_DEFAULT_BOARD_SENTINEL) return null;
    const action = parts.slice(2).join('/');
    if (ROADMAP_API_ACTIONS.has(action)) {
      return { kind: 'api', targetPath: pathname };
    }
    return null;
  }

  if (pathname.startsWith(BOOKING_API_PREFIX)) {
    const rest = pathname.slice(BOOKING_API_PREFIX.length);
    const parts = rest.split('/');
    if (parts.length !== 2 || parts[0] !== orgSlug) return null;
    const eventType = parts[1] ?? '';
    if (eventType.length === 0 || eventType.length > 60 || !BOOKING_SLUG_RE.test(eventType)) return null;
    return { kind: 'api', targetPath: pathname };
  }

  if (pathname.startsWith(CAREERS_API_PREFIX)) {
    const rest = pathname.slice(CAREERS_API_PREFIX.length);
    const parts = rest.split('/');
    if (parts[0] !== orgSlug) return null;
    if (parts.length === 1) {
      return { kind: 'api', targetPath: pathname };
    }
    if (parts.length === 3 && UUID_SEGMENT_RE.test(parts[1] ?? '') && parts[2] === 'apply') {
      return { kind: 'api', targetPath: pathname };
    }
    return null;
  }

  if (pathname.startsWith(HELP_CENTER_API_PREFIX)) {
    const rest = pathname.slice(HELP_CENTER_API_PREFIX.length);
    const parts = rest.split('/');
    if (parts[0] !== orgSlug) return null;
    if (parts.length === 1) {
      return { kind: 'api', targetPath: pathname };
    }
    if (parts.length === 2 && parts[1] === 'inquiry') {
      return { kind: 'api', targetPath: pathname };
    }
    if (parts.length === 3 && parts[1] === 'articles') {
      const articleSlug = parts[2] ?? '';
      if (articleSlug.length > 0 && articleSlug.length <= 100 && HELP_ARTICLE_SLUG_RE.test(articleSlug)) {
        return { kind: 'api', targetPath: pathname };
      }
      return null;
    }
    if (parts.length === 4 && parts[1] === 'articles' && parts[3] === 'vote') {
      const articleSlug = parts[2] ?? '';
      if (articleSlug.length > 0 && articleSlug.length <= 100 && HELP_ARTICLE_SLUG_RE.test(articleSlug)) {
        return { kind: 'api', targetPath: pathname };
      }
      return null;
    }
    return null;
  }

  if (pathname.startsWith(SIGN_PUBLIC_HUB_API_PREFIX)) {
    const rest = pathname.slice(SIGN_PUBLIC_HUB_API_PREFIX.length);
    if (rest === orgSlug) {
      return { kind: 'api', targetPath: pathname };
    }
    return null;
  }

  return null;
}

/**
 * Maps a request pathname on <orgSlug>.<base> to its internal SPA, asset, or org-bound public API target.
 * Returns null (opaque 404) for non-public paths, deferred /bio, mismatched org slugs, and unsafe paths.
 */
export function mapOrgSubdomainPath(orgSlug: string, pathname: string): OrgSubdomainRewrite | null {
  if (!isValidBoundOrgSlug(orgSlug)) return null;
  if (!isSafePathname(pathname)) return null;

  if (pathname === '/favicon.svg') {
    return { kind: 'asset', targetPath: '/favicon.svg' };
  }

  if (pathname.startsWith('/assets/')) {
    const segments = pathname.slice('/assets/'.length).split('/');
    if (segments.length === 0 || segments.some((seg) => seg.length === 0 || !SAFE_ASSET_SEGMENT_RE.test(seg))) {
      return null;
    }
    return { kind: 'asset', targetPath: pathname };
  }

  if (pathname.startsWith('/api/')) {
    return mapAllowlistedApiPath(orgSlug, pathname);
  }

  const normalized = stripSingleTrailingSlash(pathname);

  if (normalized === '/roadmap') {
    return {
      kind: 'spa',
      targetPath: `/-/roadmap/${orgSlug}`,
      defaultRoadmapBoard: true,
    };
  }

  if (normalized.startsWith('/roadmap/')) {
    const boardSlug = normalized.slice('/roadmap/'.length);
    if (boardSlug.includes('/') || !ROADMAP_SLUG_PATTERN.test(boardSlug)) return null;
    return { kind: 'spa', targetPath: `/-/roadmap/${orgSlug}/${boardSlug}` };
  }

  if (normalized.startsWith('/book/')) {
    const eventType = normalized.slice('/book/'.length);
    if (eventType.includes('/') || eventType.length === 0 || eventType.length > 60 || !BOOKING_SLUG_RE.test(eventType)) {
      return null;
    }
    return { kind: 'spa', targetPath: `/-/b/${orgSlug}/${eventType}` };
  }

  if (normalized === '/careers') {
    return { kind: 'spa', targetPath: `/careers/${orgSlug}` };
  }

  if (normalized === '/help') {
    return { kind: 'spa', targetPath: `/-/help/${orgSlug}` };
  }

  if (normalized.startsWith('/help/')) {
    const articleSlug = normalized.slice('/help/'.length);
    if (articleSlug.includes('/') || articleSlug.length === 0 || articleSlug.length > 100 || !HELP_ARTICLE_SLUG_RE.test(articleSlug)) {
      return null;
    }
    return { kind: 'spa', targetPath: `/-/help/${orgSlug}/${articleSlug}` };
  }

  if (normalized === '/sign') {
    return { kind: 'spa', targetPath: `/-/sign/p/${orgSlug}` };
  }

  // /bio stays deferred until bio pages enforce org scoping. Everything else returns opaque 404.
  return null;
}

/**
 * Builds a customer-facing portal URL:
 * - When subdomainBase is configured and valid and orgSlug is a valid non-reserved slug:
 *   https://<orgSlug>.<subdomainBase><portalPath>
 * - Otherwise (including self-hosted docker compose up with subdomainBase unset):
 *   <origin><fallbackPath>
 */
export function buildPublicPortalUrl(input: BuildPublicPortalUrlInput): string {
  const cleanOrigin = input.origin.replace(/\/+$/, '');
  const normalizedBase = normalizePublicSubdomainBase(input.subdomainBase);
  const normalizedSlug = normalizeOrgSlug(input.orgSlug);
  const validPortalPath =
    input.portalPath.startsWith('/') &&
    !input.portalPath.startsWith('//') &&
    !UNSAFE_URL_PATH_RE.test(input.portalPath);
  const validFallbackPath =
    input.fallbackPath.startsWith('/') &&
    !input.fallbackPath.startsWith('//') &&
    !UNSAFE_URL_PATH_RE.test(input.fallbackPath);

  if (
    normalizedBase !== null &&
    isValidOrgSlugFormat(normalizedSlug) &&
    !isReservedOrgSlug(normalizedSlug) &&
    validPortalPath
  ) {
    return `https://${normalizedSlug}.${normalizedBase}${input.portalPath}`;
  }

  return `${cleanOrigin}${validFallbackPath ? input.fallbackPath : '/'}`;
}
