// SPDX-License-Identifier: AGPL-3.0-only
// The consent page of an MCP client (ADR-0051 decision 2, ADR-0032, issue #2975). An MCP client sends the person to the authorization server, which
// redirects the browser to /oauth/interaction/<uid>, a page of this app on the API's own origin. The person signs in as usual (the uid is kept in this tab while
// they do), chooses the org and answers; the page asks the server for the client's details and sends the answer, and the server says where the browser goes
// next (the client's redirect address with its one-time code, or the refusal).
// The provider's interaction ids: 43 URL-safe characters; kept loose enough to follow a library change, tight enough to be a path segment.
import type { PartnerDuration, PartnerScope, TodayCoworkers } from '@ludy/kernel-contract';
import { PARTNER_BASELINE_SCOPE, PARTNER_SCOPE_IDS } from '@ludy/kernel-contract';
import { promoteMigratedItem, readLegacyAwareItem, removeMigratedItem, writeMigratedItem } from './storage-migrate.ts';

const UID = /^[A-Za-z0-9_-]{16,128}$/;
const KEY = 'ludy-pending-oauth-interaction';
const LEGACY_KEY = 'crove-pending-oauth-interaction';
// An interaction lives ten minutes at the server; the page forgets it then too.
export const PENDING_OAUTH_TTL_MS = 10 * 60 * 1000;

export const wellFormedUid = (value: string): boolean => UID.test(value);

interface Stored {
  uid: string;
  savedAt: number;
}

export function rememberInteraction(uid: string, now: number = Date.now()): void {
  if (!wellFormedUid(uid)) return;
  try {
    writeMigratedItem(sessionStorage, KEY, LEGACY_KEY, JSON.stringify({ uid, savedAt: now } satisfies Stored));
  } catch {
    // Storage may be unavailable (private mode): the person starts the connection again from the client after signing in.
  }
}

export function pendingInteraction(now: number = Date.now()): string | null {
  try {
    const entry = readLegacyAwareItem(sessionStorage, KEY, LEGACY_KEY);
    if (!entry) return null;
    const stored = JSON.parse(entry.value) as Partial<Stored> | null;
    const fresh = typeof stored?.savedAt === 'number' && stored.savedAt <= now && now - stored.savedAt < PENDING_OAUTH_TTL_MS;
    if (fresh && typeof stored?.uid === 'string' && wellFormedUid(stored.uid)) {
      if (entry.fromLegacy) promoteMigratedItem(sessionStorage, KEY, LEGACY_KEY, entry.value);
      return stored.uid;
    }
    removeMigratedItem(sessionStorage, KEY, LEGACY_KEY);
    return null;
  } catch {
    try {
      removeMigratedItem(sessionStorage, KEY, LEGACY_KEY);
    } catch {
      // Ignore unavailable storage.
    }
    return null;
  }
}

export function forgetInteraction(): void {
  try {
    removeMigratedItem(sessionStorage, KEY, LEGACY_KEY);
  } catch {
    // Nothing to forget.
  }
}

// What the server tells the consent page about the request.
export interface McpConsentDetails {
  resourceKind?: 'mcp' | undefined;
  client: { id: string; name: string; logoUri: string | null; redirectHost: string; selfDeclared: boolean };
  scopes: string[];
  expiresInDays: number;
  orgs: Array<{ orgId: string; slug: string; name: string; role: string; memberGrants: boolean; coworkers?: TodayCoworkers | undefined }>;
}

export interface PartnerConsentDirectoryCard {
  id: string;
  name: string;
  tagline: string;
  description: string;
  logoUrl: string;
  websiteUrl: string;
  privacyUrl: string;
  supportUrl: string;
  recommendedScopes: PartnerScope[];
  defaultDuration: PartnerDuration;
  recommended: boolean;
}

export interface PartnerConsentDetails {
  resourceKind: 'partner';
  client: { id: string; name: string; logoUri: string | null; redirectHost: string; selfDeclared: boolean };
  directoryPartner?: PartnerConsentDirectoryCard | null | undefined;
  scopes: PartnerScope[];
  durations: readonly PartnerDuration[];
  orgs: Array<{ orgId: string; slug: string; name: string; role: string }>;
}

export type ConsentDetails = McpConsentDetails | PartnerConsentDetails;

export function isPartnerConsentDetails(details: ConsentDetails | undefined | null): details is PartnerConsentDetails {
  return details?.resourceKind === 'partner';
}

export const PARTNER_CONSENT_STEPS = ['org', 'scopes', 'duration', 'review'] as const;
export type PartnerConsentStep = (typeof PARTNER_CONSENT_STEPS)[number];

export const PARTNER_OPTIONAL_SCOPE_IDS = [
  'finance:partner:dossier',
  'finance:partner:doc-request',
  'finance:partner:propose',
] as const satisfies readonly PartnerScope[];

// Builds a validated partner consent POST payload: baseline read scope is always included,
// optional scopes are intersected with what the client actually requested, and ordering follows PARTNER_SCOPE_IDS.
export function buildPartnerConsentPayload(params: {
  orgId: string;
  optionalScopes: readonly PartnerScope[];
  askedScopes: readonly PartnerScope[];
  duration: PartnerDuration;
}): {
  decision: 'approve';
  orgId: string;
  partnerScopes: PartnerScope[];
  duration: PartnerDuration;
} {
  const asked = new Set<PartnerScope>(params.askedScopes);
  const selected = new Set<PartnerScope>([PARTNER_BASELINE_SCOPE]);
  for (const scope of params.optionalScopes) {
    if (asked.has(scope)) {
      selected.add(scope);
    }
  }
  const partnerScopes = PARTNER_SCOPE_IDS.filter((scope) => selected.has(scope));
  return {
    decision: 'approve',
    orgId: params.orgId,
    partnerScopes,
    duration: params.duration,
  };
}

// Where the browser may be sent after an answer: the server's resume address on this origin. Anything else is refused.
export function safeResume(redirectTo: string, origin: string): string | null {
  try {
    const url = new URL(redirectTo, origin);
    return url.origin === origin && url.pathname.startsWith('/oauth/authorize/') ? url.toString() : null;
  } catch {
    return null;
  }
}
