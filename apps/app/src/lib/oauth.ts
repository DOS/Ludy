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

export type OAuthAttemptOrigin = 'facebook_page' | 'unified_calendar';

function isValidOAuthOrigin(value: unknown): value is OAuthAttemptOrigin {
  return value === 'facebook_page' || value === 'unified_calendar';
}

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
      ...(isValidOAuthOrigin(options?.origin) ? { origin: options.origin } : {}),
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
    const origin = isValidOAuthOrigin(pending.origin) ? pending.origin : undefined;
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

export type OAuthCallbackErrorCategory =
  | 'redirect_uri_mismatch'
  | 'app_configuration'
  | 'access_denied'
  | 'scope_permission'
  | 'provider_unavailable'
  | 'unknown';

export interface OAuthCallbackError {
  category: OAuthCallbackErrorCategory;
  code: string;
  providerCode?: string;
}

const KNOWN_OAUTH_ERROR_CODES = new Set([
  'access_denied',
  'denied',
  'user_cancelled_login',
  'user_cancelled_authorize',
  'redirect_uri_mismatch',
  'invalid_redirect_uri',
  'url_blocked',
  'invalid_scope',
  'insufficient_scope',
  'permission_denied',
  'unauthorized_client',
  'invalid_client',
  'app_not_active',
  'unsupported_response_type',
  'invalid_request',
  'server_error',
  'temporarily_unavailable',
  'hub_error',
  'provider_error',
  'oauth_error',
  'login_required',
  'interaction_required',
  'consent_required',
  'temporarily_blocked',
]);
const SAFE_OAUTH_REASON = /^[a-z0-9_-]{1,64}$/;
const SAFE_OAUTH_PROVIDER_CODE = /^\d{1,10}$/;

const OAUTH_HUB_SLUGS: Readonly<Record<string, string>> = {
  meta_ads: 'meta-ads',
  google_ads: 'google-ads',
  tiktok_ads: 'tiktok-ads',
  x_ads: 'x-ads',
  linkedin_ads: 'linkedin-ads',
  metawrite_ads: 'metawrite-ads',
  googlewrite_ads: 'googlewrite-ads',
  tiktokwrite_ads: 'tiktokwrite-ads',
  xwrite_ads: 'xwrite-ads',
  facebook_page: 'facebook-page',
  instagram: 'instagram',
  zalo_oa: 'zalo-oa',
  threads: 'threads',
  linkedin: 'linkedin',
  linkedin_page: 'linkedin-page',
  youtube: 'youtube',
  tiktok: 'tiktok',
  x: 'x',
};

export function oauthHubSlugForProvider(provider: string): string | null {
  return Object.hasOwn(OAUTH_HUB_SLUGS, provider) ? (OAUTH_HUB_SLUGS[provider] ?? null) : null;
}

// Classifies OAuth callback query errors into safe, structured diagnostics without ever retaining raw
// provider descriptions, tokens, secrets, arbitrary query text, or internal host URLs (#13206).
export function classifyOAuthCallbackError(params: URLSearchParams): OAuthCallbackError | null {
  const rawError = params.get('error')?.trim() ?? '';
  const rawErrorCode = params.get('error_code')?.trim() ?? '';
  if (rawError === '' && rawErrorCode === '') return null;

  const lowerError = rawError.toLowerCase();
  const code = KNOWN_OAUTH_ERROR_CODES.has(lowerError) ? lowerError : 'oauth_error';
  const providerCode = SAFE_OAUTH_PROVIDER_CODE.test(rawErrorCode) ? rawErrorCode : undefined;
  const rawReason = params.get('error_reason')?.trim().toLowerCase() ?? '';
  const reason = SAFE_OAUTH_REASON.test(rawReason) ? rawReason : '';
  // Inspect only a bounded lowercase snippet locally for category hints; never store or render raw description text.
  const hint = `${params.get('error_description') ?? ''} ${params.get('error_message') ?? ''}`.slice(0, 512).toLowerCase();

  let category: OAuthCallbackErrorCategory = 'unknown';
  if (
    code === 'redirect_uri_mismatch' ||
    code === 'invalid_redirect_uri' ||
    code === 'url_blocked' ||
    providerCode === '191' ||
    providerCode === '1349168' ||
    providerCode === '1349195' ||
    /redirect_uri|url blocked|can't load url|cannot load url|domain of this url isn't included|valid oauth redirect/.test(hint)
  ) {
    category = 'redirect_uri_mismatch';
  } else if (
    (code === 'access_denied' && reason === 'user_denied') ||
    code === 'user_cancelled_login' ||
    code === 'user_cancelled_authorize'
  ) {
    // Meta sends error=access_denied&error_code=200&error_reason=user_denied when a user clicks Cancel;
    // LinkedIn sends error=user_cancelled_login or error=user_cancelled_authorize.
    category = 'access_denied';
  } else if (
    code === 'invalid_scope' ||
    code === 'insufficient_scope' ||
    code === 'permission_denied' ||
    reason === 'invalid_scope' ||
    reason === 'insufficient_scope' ||
    providerCode === '10' ||
    providerCode === '200' ||
    /invalid scope|insufficient scope|missing permission|ads_read|ads_management/.test(hint)
  ) {
    category = 'scope_permission';
  } else if (
    code === 'unauthorized_client' ||
    code === 'invalid_client' ||
    code === 'app_not_active' ||
    code === 'unsupported_response_type' ||
    code === 'invalid_request' ||
    providerCode === '101' ||
    providerCode === '1349125' ||
    providerCode === '1349174' ||
    /app not active|development mode|feature unavailable|not accessible|invalid app/.test(hint)
  ) {
    category = 'app_configuration';
  } else if (code === 'server_error' || code === 'temporarily_unavailable' || code === 'hub_error' || code === 'provider_error') {
    category = 'provider_unavailable';
  } else if (code === 'access_denied' || code === 'denied' || code === 'user_cancelled_login' || code === 'user_cancelled_authorize' || reason === 'user_denied') {
    category = 'access_denied';
  }

  return providerCode ? { category, code, providerCode } : { category, code };
}

// Distinguishes a person clicking Cancel in the provider dialog from an authorization or configuration error.
export function isOAuthUserCancellation(params: URLSearchParams, classified: OAuthCallbackError): boolean {
  if (classified.category !== 'access_denied') {
    return false;
  }
  if (classified.code === 'user_cancelled_login' || classified.code === 'user_cancelled_authorize') {
    return true;
  }
  if (classified.code !== 'access_denied') {
    return false;
  }
  const rawReason = params.get('error_reason')?.trim().toLowerCase() ?? '';
  if (rawReason === 'user_denied') return true;
  return rawReason === '' && classified.providerCode === undefined;
}

export type OAuthOutcome =
  | { kind: 'select'; selectionId: string; candidates: OAuthSelectionCandidate[]; failed: OAuthFailedAccountResult[]; skipped: number }
  | { kind: 'connected'; connections: OAuthAccountResult[]; failed: OAuthFailedAccountResult[]; skipped: number }
  | { kind: 'cancelled' }
  | { kind: 'oauth_error'; callbackError: OAuthCallbackError }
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
