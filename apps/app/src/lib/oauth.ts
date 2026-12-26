// Connecting a channel or GitHub App through a provider's OAuth dialog (Social plan S6, #5158 ADR-0060).
// Callback / Setup URL on the web app: <APP_URL|PUBLIC_URL>/channels/oauth/<provider>/callback
// (for GitHub App: <APP_URL|PUBLIC_URL>/channels/oauth/github_app/callback).
// The provider returns the browser to that single org-agnostic address, so the screen starting the attempt remembers
// which org (and optional project setup options) it belongs to under the random state.
import type { OAuthSelectionCandidate } from '@ludy/kernel-contract';
import { takeMigratedItem, writeMigratedItem } from './storage-migrate.ts';

const PREFIX = 'ludy.oauth.';
const LEGACY_PREFIX = 'crove.oauth.';
const MAX_AGE_MS = 15 * 60 * 1000;

export type OAuthAttemptOrigin = 'facebook_page';

export interface OAuthAttemptDetails {
  slug: string;
  origin?: OAuthAttemptOrigin;
}

export interface GithubOAuthAttempt {
  slug: string;
  projectId: string;
  taskKeyPrefix: string | null;
  backfillTaskNumbers: boolean;
}

interface Pending {
  slug: string;
  at: number;
  origin?: OAuthAttemptOrigin;
  projectId?: string;
  taskKeyPrefix?: string | null;
  backfillTaskNumbers?: boolean;
}

export function rememberOAuthAttempt(state: string, slug: string, options?: { origin?: OAuthAttemptOrigin | undefined }): void {
  try {
    const pending: Pending = {
      slug,
      at: Date.now(),
      ...(options?.origin === 'facebook_page' ? { origin: options.origin } : {}),
    };
    writeMigratedItem(sessionStorage, PREFIX + state, LEGACY_PREFIX + state, JSON.stringify(pending));
  } catch {
    // Storage off (private mode): the callback screen then asks to start again.
  }
}

export function rememberGithubOAuthAttempt(state: string, details: GithubOAuthAttempt): void {
  try {
    writeMigratedItem(
      sessionStorage,
      PREFIX + state,
      LEGACY_PREFIX + state,
      JSON.stringify({
        slug: details.slug,
        projectId: details.projectId,
        taskKeyPrefix: details.taskKeyPrefix,
        backfillTaskNumbers: details.backfillTaskNumbers,
        at: Date.now(),
      } satisfies Pending),
    );
  } catch {
    // Storage off (private mode): the callback screen then asks to start again.
  }
}

// The org slug and optional flow origin of the attempt, once: the entry is removed as it is read, and an entry older
// than the attempt's lifetime is ignored.
export function takeOAuthAttemptDetails(state: string): OAuthAttemptDetails | null {
  try {
    const raw = takeMigratedItem(sessionStorage, PREFIX + state, LEGACY_PREFIX + state);
    if (!raw) return null;
    const pending = JSON.parse(raw) as Partial<Pending>;
    if (
      typeof pending.slug !== 'string' ||
      typeof pending.at !== 'number' ||
      !Number.isFinite(pending.at) ||
      Date.now() - pending.at > MAX_AGE_MS
    ) {
      return null;
    }
    const origin = pending.origin === 'facebook_page' ? pending.origin : undefined;
    return origin ? { slug: pending.slug, origin } : { slug: pending.slug };
  } catch {
    return null;
  }
}

// The org slug of the attempt, once: kept for callers that only need the slug.
export function takeOAuthAttempt(state: string): string | null {
  return takeOAuthAttemptDetails(state)?.slug ?? null;
}

export function takeGithubOAuthAttempt(state: string): GithubOAuthAttempt | null {
  try {
    const raw = takeMigratedItem(sessionStorage, PREFIX + state, LEGACY_PREFIX + state);
    if (!raw) return null;
    const pending = JSON.parse(raw) as Partial<Pending>;
    if (
      typeof pending.slug !== 'string' ||
      typeof pending.projectId !== 'string' ||
      typeof pending.at !== 'number' ||
      Date.now() - pending.at > MAX_AGE_MS
    ) {
      return null;
    }
    return {
      slug: pending.slug,
      projectId: pending.projectId,
      taskKeyPrefix: typeof pending.taskKeyPrefix === 'string' ? pending.taskKeyPrefix : null,
      backfillTaskNumbers: pending.backfillTaskNumbers === true,
    };
  } catch {
    return null;
  }
}

// What a finished attempt hands from the callback address to the org's own screen (#12694), which shows it in a dialog.
export interface OAuthAccountResult {
  displayName: string;
}
export interface OAuthFailedAccountResult {
  displayName: string;
  code: string;
}
export type OAuthOutcome =
  | { kind: 'select'; selectionId: string; candidates: OAuthSelectionCandidate[]; failed: OAuthFailedAccountResult[]; skipped: number }
  | { kind: 'connected'; connections: OAuthAccountResult[]; failed: OAuthFailedAccountResult[]; skipped: number }
  | { kind: 'cancelled' }
  | { kind: 'error'; error: unknown };

export type OAuthSurface = 'channels' | 'ads';

export interface OAuthHandoff {
  slug: string;
  surface: OAuthSurface;
  provider: string;
  origin?: OAuthAttemptOrigin | undefined;
  outcome: OAuthOutcome;
}

// Long enough for the next screen to load on a slow phone, short enough that a result nobody picked up does not open later.
export const OAUTH_HANDOFF_MAX_AGE_MS = 2 * 60 * 1000;

// Kept in memory only: account names and the selection id never enter the address bar, the history or storage, and a reload drops them.
let handoff: { value: OAuthHandoff; at: number } | null = null;

export function putOAuthHandoff(value: OAuthHandoff): void {
  handoff = { value, at: Date.now() };
}

// Reading leaves the result in place, so a render React throws away does not lose it; the screen that shows it clears it.
export function peekOAuthHandoff(slug: string, surface: OAuthSurface): OAuthHandoff | null {
  if (!handoff || handoff.value.slug !== slug || handoff.value.surface !== surface) return null;
  return Date.now() - handoff.at <= OAUTH_HANDOFF_MAX_AGE_MS ? handoff.value : null;
}

export function clearOAuthHandoff(value: OAuthHandoff): void {
  if (handoff?.value === value) handoff = null;
}
