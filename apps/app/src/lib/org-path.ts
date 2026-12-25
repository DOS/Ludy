// SPDX-License-Identifier: AGPL-3.0-only
// Shared parser for root org URLs (/<slug>/<screen>...) and legacy /o/<slug>/<screen>... paths (#8760).

const NON_ORG_ROOTS = new Set([
  '-',
  'api',
  'login',
  'clients',
  'mfa',
  'reset-password',
  'onboarding',
  'careers',
  'oauth',
  'channels',
  'calendar',
  'connect',
  'kiosk',
]);

function decodeLower(raw: string): string {
  try {
    return decodeURIComponent(raw).toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

export interface ParsedOrgPath {
  readonly slug: string;
  readonly segments: readonly string[];
  readonly screen: string;
  readonly legacy: boolean;
}

/** True when a top-level path segment belongs to a reserved non-org route prefix (never an org slug). */
export function isReservedNonOrgSlug(slug: string): boolean {
  const lower = decodeLower(slug);
  return lower === 'o' || NON_ORG_ROOTS.has(lower);
}

/**
 * Parses an app pathname under `/<slug>/...` (or legacy `/o/<slug>/...`), returning null for
 * static top-level non-org routes (`/login`, `/careers/...`, `/-/...`, `/meetings/oauth/...`, etc.).
 */
export function parseOrgPathname(pathname: string): ParsedOrgPath | null {
  const clean = pathname.split(/[?#]/, 1)[0]!.replace(/\/+$/, '');
  const parts = clean.split('/');
  const first = parts[1];
  if (!first) return null;

  const firstLower = decodeLower(first);
  if (firstLower === 'o') {
    const slug = parts[2];
    if (!slug) return null;
    const segments = parts.slice(3);
    return { slug, segments, screen: segments.join('/'), legacy: true };
  }

  if (NON_ORG_ROOTS.has(firstLower)) return null;
  if ((firstLower === 'meetings' || firstLower === 'marketplace' || firstLower === 'bank-feed') && decodeLower(parts[2] ?? '') === 'oauth') {
    return null;
  }

  const segments = parts.slice(2);
  return { slug: first, segments, screen: segments.join('/'), legacy: false };
}
