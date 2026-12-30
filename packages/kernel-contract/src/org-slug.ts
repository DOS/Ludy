// SPDX-License-Identifier: AGPL-3.0-only
// Authoritative reserved org-slug blocklist and validation helpers (issue #8759, owner decision 2026-12-14).
// Protects all top-level HTTP and SPA route prefixes so org slugs never collide with system or public paths.
import { z } from 'zod';

export const ORG_SLUG_MIN_LENGTH = 2;
export const ORG_SLUG_MAX_LENGTH = 48;
export const ORG_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;

export const RESERVED_ORG_SLUGS = [
  '-',
  'o',
  'api',
  'auth',
  'auth-templates',
  'oauth',
  'oauth-login',
  'connect',
  'login',
  'logout',
  'signup',
  'mfa',
  'reset-password',
  'onboarding',
  'clients',
  'careers',
  'channels',
  'calendar',
  'meetings',
  'marketplace',
  'mcp',
  'cal',
  'l',
  'b',
  's',
  'p',
  'assets',
  'healthz',
  'readyz',
  'version',
  'status',
  'favicon.svg',
  'manifest.webmanifest',
  'robots.txt',
  'sitemap.xml',
  '.well-known',
  'admin',
  'app',
  'org',
  'orgs',
  'settings',
  'overview',
  'inbox',
  'notifications',
  'home',
  'dashboard',
  'help',
  'support',
  'docs',
  'legal',
  'privacy',
  'terms',
  'public',
  'static',
  'www',
  'system',
  // Unified public org subdomain reservations (#13922, #13954).
  'beta',
  'beta-api',
  'beta-app',
  'billing',
  'cdn',
  'cloud',
  'dev',
  'mail',
  'preview',
  'staging',
  'test',
  'ws',
] as const;

export type ReservedOrgSlug = (typeof RESERVED_ORG_SLUGS)[number];

const RESERVED_ORG_SLUG_SET: ReadonlySet<string> = new Set(RESERVED_ORG_SLUGS);

export function normalizeOrgSlug(raw: string): string {
  return raw.trim().toLowerCase();
}

export function isReservedOrgSlug(slug: string): boolean {
  return RESERVED_ORG_SLUG_SET.has(normalizeOrgSlug(slug));
}

export function isValidOrgSlugFormat(slug: string): boolean {
  const normalized = normalizeOrgSlug(slug);
  return (
    normalized.length >= ORG_SLUG_MIN_LENGTH &&
    normalized.length <= ORG_SLUG_MAX_LENGTH &&
    ORG_SLUG_PATTERN.test(normalized) &&
    !normalized.includes('--')
  );
}

export const zOrgSlug = z
  .string()
  .transform(normalizeOrgSlug)
  .refine((value) => value.length >= ORG_SLUG_MIN_LENGTH && value.length <= ORG_SLUG_MAX_LENGTH, {
    message: 'ORG_SLUG_INVALID',
  })
  .refine((value) => ORG_SLUG_PATTERN.test(value) && !value.includes('--'), {
    message: 'ORG_SLUG_INVALID',
  })
  .refine((value) => !isReservedOrgSlug(value), {
    message: 'ORG_SLUG_RESERVED',
  });

export const zOrgSlugRenameInput = z.object({
  slug: z.string().trim().min(1).max(ORG_SLUG_MAX_LENGTH),
});

export type OrgSlugRenameInput = z.infer<typeof zOrgSlugRenameInput>;
