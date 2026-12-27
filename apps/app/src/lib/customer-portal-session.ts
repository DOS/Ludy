// SPDX-License-Identifier: AGPL-3.0-only
// In-memory-only session cache of freshly issued Unified Customer Self-Service Hub paths (/-/customer#<token>).
// Raw tokens are NEVER persisted to localStorage, sessionStorage, IndexedDB, or URLs; they live only in
// the current browser tab memory while the active linkId matches the server's activePortalLinkId (#12389).
import { CUSTOMER_PORTAL_PAGE_PATH, CUSTOMER_PORTAL_TOKEN_PATTERN } from '@ludy/kernel-contract';

export interface CachedCustomerPortalLink {
  linkId: string;
  path: string;
}

const linksByOrgParty = new Map<string, CachedCustomerPortalLink>();

const cacheKey = (orgSlug: string, partyId: string): string => `${orgSlug}:${partyId.toLowerCase()}`;

function isValidPortalPath(path: string): boolean {
  if (!path.startsWith(`${CUSTOMER_PORTAL_PAGE_PATH}#`)) return false;
  const token = path.slice(CUSTOMER_PORTAL_PAGE_PATH.length + 1);
  return CUSTOMER_PORTAL_TOKEN_PATTERN.test(token);
}

export function rememberCustomerPortalLink(
  orgSlug: string | null | undefined,
  partyIds: readonly (string | null | undefined)[],
  entry: CachedCustomerPortalLink,
): void {
  if (!orgSlug || !isValidPortalPath(entry.path)) return;
  for (const partyId of partyIds) {
    if (partyId) linksByOrgParty.set(cacheKey(orgSlug, partyId), entry);
  }
}

export function getCustomerPortalLink(
  orgSlug: string | null | undefined,
  partyId: string | null | undefined,
  expectedLinkId?: string | null,
): CachedCustomerPortalLink | null {
  if (!orgSlug || !partyId) return null;
  const cached = linksByOrgParty.get(cacheKey(orgSlug, partyId)) ?? null;
  if (!cached) return null;
  if (expectedLinkId && cached.linkId !== expectedLinkId) return null;
  return cached;
}

export function forgetCustomerPortalLink(linkId: string): void {
  for (const [key, entry] of linksByOrgParty.entries()) {
    if (entry.linkId === linkId) linksByOrgParty.delete(key);
  }
}

export function forgetCustomerPortalLinksForParty(
  orgSlug: string | null | undefined,
  partyIds: readonly (string | null | undefined)[],
): void {
  if (!orgSlug) return;
  for (const partyId of partyIds) {
    if (partyId) linksByOrgParty.delete(cacheKey(orgSlug, partyId));
  }
}

export function clearCustomerPortalLinks(): void {
  linksByOrgParty.clear();
}

export function absoluteCustomerPortalUrl(path: string): string {
  if (typeof window === 'undefined') return path;
  return `${window.location.origin}${path}`;
}
