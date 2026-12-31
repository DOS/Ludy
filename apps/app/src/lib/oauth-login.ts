// SPDX-License-Identifier: AGPL-3.0-only
// Signing in through the identity provider's OAuth App (issue #4704, ADR-0028 amendment 2026-11-24). The provider is a Supabase
// Auth project with its OAuth 2.1 server on: the app sends the browser to its authorize endpoint with a PKCE challenge (S256) and
// the client id of the deployment's OAuth App, the provider signs the person in on its own page and sends the browser back to
// this app's redirect URI with a one-time code, and the app redeems the code at the provider's token endpoint (a public
// client: no secret) for an access and a refresh token, which it hands to auth-js like any session.
//
// What is kept where, and for how long (the same rules as lib/hosted-login.ts):
// - The state and the code verifier live in sessionStorage only (this tab, never localStorage, never a cookie, never in a
//   URL), under one key, and are removed the moment the callback is read, before anything is sent: a code is redeemed at
//   most once from this tab, a failure means starting again, and a second tab or a replayed callback finds nothing.
// - A started sign-in is good for 10 minutes; an older one is refused.
// - The callback must carry the state this tab made (exact match) and arrive at the exact redirect URI it was started with.
//   The code is sent only to the token endpoint the kernel configured, with no cookies, no referrer, no redirect followed and
//   no cache.
// - What comes back is not trusted for more than it is: a JSON object with a non-empty access and refresh token, and an
//   access token that names this app's client (its `client_id` claim is read, not verified: the kernel verifies it).
// A session of an OAuth client is refreshed at the token endpoint with the client id (`oauthRefreshFetch`): Supabase Auth
// refuses its plain /token refresh for such a session. Nothing here is logged.
import { pkceChallenge, randomToken, safeReturnPath, type HostedFailure, type HostedStorage } from './hosted-login.ts';

export interface OauthSignInConfig {
  clientId: string;
  authorizeUrl: string;
  tokenUrl: string;
  // The words on the button (AUTH_OAUTH_NAME); null: a generic label.
  name: string | null;
  // Public page to navigate to after a local sign-out (AUTH_POST_LOGOUT_URL); null or absent: stay on /login.
  postLogoutUrl?: string | null;
}

export const OAUTH_STORAGE_KEY = 'ludy-oauth-login';
export const OAUTH_MFA_ATTEMPT_KEY = 'ludy-oauth-mfa-attempted';
export const OAUTH_MFA_ATTEMPT_TTL_MS = 5 * 60_000;
export const OAUTH_STEP_UP_ATTEMPT_KEY = 'ludy-oauth-step-up-attempt';
export const OAUTH_STEP_UP_ATTEMPT_TTL_MS = 15 * 60_000;
export const OAUTH_LOGIN_ATTEMPT_KEY = 'ludy-oauth-login-attempted';
export const OAUTH_LOGIN_ATTEMPT_TTL_MS = 2 * 60_000;
export const OAUTH_REDIRECT_SETTLE_MS = 8_000;
export const OAUTH_SIGNED_OUT_KEY = 'ludy-oauth-signed-out';
export const OAUTH_ACCOUNT_NOT_ALLOWED_KEY = 'ludy-oauth-account-not-allowed';
export const OAUTH_CALLBACK_PATH = '/oauth-login/callback';
export const DESKTOP_OAUTH_REDIRECT_URI = 'vn.ludy.desktop://oauth-login/callback';
export const OAUTH_SCOPE = 'openid email profile';
export const OAUTH_MAX_AGE_MS = 10 * 60_000;

export function resolveOauthRedirectUri(origin: string, desktopRedirectUri?: string | null | undefined): string {
  // Only honor the exact hardcoded Desktop RFC 8252 redirect URI; never trust arbitrary strings from window.
  return desktopRedirectUri === DESKTOP_OAUTH_REDIRECT_URI
    ? DESKTOP_OAUTH_REDIRECT_URI
    : `${origin}${OAUTH_CALLBACK_PATH}`;
}

export function detectDesktopOauthRedirectUri(): string | null {
  try {
    if (typeof window === 'undefined') return null;
    const candidate = (window as { ludyWorkspace?: { oauthRedirectUri?: unknown } }).ludyWorkspace?.oauthRedirectUri;
    return candidate === DESKTOP_OAUTH_REDIRECT_URI ? DESKTOP_OAUTH_REDIRECT_URI : null;
  } catch {
    return null;
  }
}

function defaultSessionStorage(): HostedStorage | null {
  try {
    return typeof window === 'undefined' ? null : (window.sessionStorage ?? null);
  } catch {
    return null;
  }
}

// Tab-scoped loop guard for OAuth /mfa auto-redirect (#6874): if the identity provider still returns an aal1 session
// after one re-auth attempt, /mfa stops auto-redirecting and shows an actionable error with a manual retry button.
export function hasRecentOauthMfaAttempt(deps?: { storage?: HostedStorage | null; now?: () => number }): boolean {
  const storage = deps?.storage !== undefined ? deps.storage : defaultSessionStorage();
  if (!storage) return false;
  let raw: string | null = null;
  try {
    raw = storage.getItem(OAUTH_MFA_ATTEMPT_KEY);
  } catch {
    return false;
  }
  if (raw === null) return false;
  const attemptedAt = Number(raw);
  const now = (deps?.now ?? Date.now)();
  if (!Number.isFinite(attemptedAt) || now - attemptedAt >= OAUTH_MFA_ATTEMPT_TTL_MS || attemptedAt > now + 60_000) {
    try {
      storage.removeItem(OAUTH_MFA_ATTEMPT_KEY);
    } catch {
      // Ignore storage cleanup errors in restricted browsing modes.
    }
    return false;
  }
  return true;
}

export function markOauthMfaAttempt(deps?: { storage?: HostedStorage | null; now?: () => number }): void {
  const storage = deps?.storage !== undefined ? deps.storage : defaultSessionStorage();
  if (!storage) return;
  try {
    storage.setItem(OAUTH_MFA_ATTEMPT_KEY, String((deps?.now ?? Date.now)()));
  } catch {
    // Ignore storage write failures in restricted browsing modes.
  }
}

export function clearOauthMfaAttempt(storage?: HostedStorage | null): void {
  const target = storage !== undefined ? storage : defaultSessionStorage();
  if (!target) return;
  try {
    target.removeItem(OAUTH_MFA_ATTEMPT_KEY);
  } catch {
    // Ignore storage removal failures in restricted browsing modes.
  }
}

// The step-up round trip to the identity provider (#7255). A Supabase Auth OAuth 2.1 server ignores `prompt=login` and redeems
// every authorization code into a NEW session whose only `amr` entry is `oauth_provider/authorization_code` (aal1), whatever
// second factor the person passed on the provider's own page; the kernel then answers STEP_UP_REQUIRED again, forever. Before
// the redirect the dialog records the session it leaves from; when it opens again on a different session (the provider did sign
// the person in again) whose token still has no second-factor `amr` entry, re-verifying cannot help, and the dialog says so
// instead of offering the same button. This only words the screen: the claims are read, not verified, and the kernel's rule
// (a second factor in the last 5 minutes) is unchanged.
// The `amr` methods that prove a second factor: the kernel's set (apps/kernel/src/auth.ts, SECOND_FACTORS).
const SECOND_FACTOR_AMR = new Set(['totp', 'mfa/totp', 'phone', 'mfa/phone', 'webauthn', 'mfa/webauthn']);

// True when the token's `amr` names a second factor as the kernel reads it (mfaTimestamp): an entry whose `method` is in the
// set and whose `timestamp` is a finite number.
export function tokenHasSecondFactor(claims: Record<string, unknown> | null): boolean {
  const amr = claims?.['amr'];
  if (!Array.isArray(amr)) return false;
  return amr.some((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const { method, timestamp } = entry as { method?: unknown; timestamp?: unknown };
    return typeof method === 'string' && SECOND_FACTOR_AMR.has(method) && typeof timestamp === 'number' && Number.isFinite(timestamp);
  });
}

function tokenSessionId(accessToken: string | null): string | null {
  const id = accessToken ? jwtClaims(accessToken)?.['session_id'] : undefined;
  return typeof id === 'string' && id !== '' ? id.toLowerCase() : null;
}

// Records, before the step-up redirect, when it started and the session it leaves from (null when there is none).
export function markOauthStepUpAttempt(accessToken: string | null, deps?: { storage?: HostedStorage | null; now?: () => number }): void {
  const storage = deps?.storage !== undefined ? deps.storage : defaultSessionStorage();
  if (!storage) return;
  try {
    storage.setItem(OAUTH_STEP_UP_ATTEMPT_KEY, JSON.stringify({ at: (deps?.now ?? Date.now)(), sessionId: tokenSessionId(accessToken) }));
  } catch {
    // Ignore storage write failures in restricted browsing modes.
  }
}

export function clearOauthStepUpAttempt(storage?: HostedStorage | null): void {
  const target = storage !== undefined ? storage : defaultSessionStorage();
  if (!target) return;
  try {
    target.removeItem(OAUTH_STEP_UP_ATTEMPT_KEY);
  } catch {
    // Ignore storage removal failures in restricted browsing modes.
  }
}

// 'noSecondFactor' when a step-up round trip started from this tab in the last OAUTH_STEP_UP_ATTEMPT_TTL_MS came back on a
// new session whose token names no second factor; 'none' otherwise (no attempt, the same session because the person did not
// finish on the provider, or a token that names a second factor). An expired or unreadable record is removed.
export function oauthStepUpOutcome(accessToken: string | null, deps?: { storage?: HostedStorage | null; now?: () => number }): 'none' | 'noSecondFactor' {
  const storage = deps?.storage !== undefined ? deps.storage : defaultSessionStorage();
  if (!storage) return 'none';
  let raw: string | null = null;
  try {
    raw = storage.getItem(OAUTH_STEP_UP_ATTEMPT_KEY);
  } catch {
    return 'none';
  }
  if (raw === null) return 'none';
  let record: { at?: unknown; sessionId?: unknown } | null = null;
  try {
    const parsed: unknown = JSON.parse(raw);
    record = parsed !== null && typeof parsed === 'object' ? (parsed as { at?: unknown; sessionId?: unknown }) : null;
  } catch {
    record = null;
  }
  const now = (deps?.now ?? Date.now)();
  const at = record?.at;
  const left = record?.sessionId;
  const valid =
    typeof at === 'number' && Number.isFinite(at) && now - at < OAUTH_STEP_UP_ATTEMPT_TTL_MS && at <= now + 60_000 && (left === null || typeof left === 'string');
  if (!valid) {
    clearOauthStepUpAttempt(storage);
    return 'none';
  }
  const current = tokenSessionId(accessToken);
  if (accessToken === null || current === null || current === left) return 'none';
  return tokenHasSecondFactor(jwtClaims(accessToken)) ? 'none' : 'noSecondFactor';
}

// Tab-scoped loop guard for OAuth /login auto-redirect (#6961): if the user returns from the identity provider via
// browser Back or an error within the TTL, /login stops auto-redirecting and shows the manual sign-in button.
export function hasRecentOauthLoginAttempt(deps?: { storage?: HostedStorage | null; now?: () => number }): boolean {
  const storage = deps?.storage !== undefined ? deps.storage : defaultSessionStorage();
  if (!storage) return false;
  let raw: string | null = null;
  try {
    raw = storage.getItem(OAUTH_LOGIN_ATTEMPT_KEY);
  } catch {
    return false;
  }
  if (raw === null) return false;
  const attemptedAt = Number(raw);
  const now = (deps?.now ?? Date.now)();
  if (!Number.isFinite(attemptedAt) || now - attemptedAt >= OAUTH_LOGIN_ATTEMPT_TTL_MS || attemptedAt > now + 60_000) {
    try {
      storage.removeItem(OAUTH_LOGIN_ATTEMPT_KEY);
    } catch {
      // Ignore storage cleanup errors in restricted browsing modes.
    }
    return false;
  }
  return true;
}

export function markOauthLoginAttempt(deps?: { storage?: HostedStorage | null; now?: () => number }): void {
  const storage = deps?.storage !== undefined ? deps.storage : defaultSessionStorage();
  if (!storage) return;
  try {
    storage.setItem(OAUTH_LOGIN_ATTEMPT_KEY, String((deps?.now ?? Date.now)()));
  } catch {
    // Ignore storage write failures in restricted browsing modes.
  }
}

export function clearOauthLoginAttempt(storage?: HostedStorage | null): void {
  const target = storage !== undefined ? storage : defaultSessionStorage();
  if (!target) return;
  try {
    target.removeItem(OAUTH_LOGIN_ATTEMPT_KEY);
  } catch {
    // Ignore storage removal failures in restricted browsing modes.
  }
}

// Tab-scoped hold after an explicit sign-out (#6961), so /login stays on the manual button instead of bouncing right
// back into the identity provider's active session.
export function hasOauthSignedOutHold(storage?: HostedStorage | null): boolean {
  const target = storage !== undefined ? storage : defaultSessionStorage();
  if (!target) return false;
  try {
    return target.getItem(OAUTH_SIGNED_OUT_KEY) === '1';
  } catch {
    return false;
  }
}

export function markOauthSignedOut(storage?: HostedStorage | null): void {
  const target = storage !== undefined ? storage : defaultSessionStorage();
  if (!target) return;
  try {
    target.setItem(OAUTH_SIGNED_OUT_KEY, '1');
  } catch {
    // Ignore storage write failures in restricted browsing modes.
  }
}

export function clearOauthSignedOut(storage?: HostedStorage | null): void {
  const target = storage !== undefined ? storage : defaultSessionStorage();
  if (!target) return;
  try {
    target.removeItem(OAUTH_SIGNED_OUT_KEY);
  } catch {
    // Ignore storage removal failures in restricted browsing modes.
  }
}

// Tab-scoped hold & notice marker set when signing out from an ACCOUNT_NOT_ALLOWED refusal (#13412):
// keeps /login from auto-redirecting back into OAuth and shows switch-account guidance without storing PII.
export function hasOauthAccountNotAllowedHold(storage?: HostedStorage | null): boolean {
  const target = storage !== undefined ? storage : defaultSessionStorage();
  if (!target) return false;
  try {
    return target.getItem(OAUTH_ACCOUNT_NOT_ALLOWED_KEY) === '1';
  } catch {
    return false;
  }
}

export function markOauthAccountNotAllowed(storage?: HostedStorage | null): void {
  const target = storage !== undefined ? storage : defaultSessionStorage();
  if (!target) return;
  try {
    target.setItem(OAUTH_ACCOUNT_NOT_ALLOWED_KEY, '1');
  } catch {
    // Ignore storage write failures in restricted browsing modes.
  }
}

export function clearOauthAccountNotAllowed(storage?: HostedStorage | null): void {
  const target = storage !== undefined ? storage : defaultSessionStorage();
  if (!target) return;
  try {
    target.removeItem(OAUTH_ACCOUNT_NOT_ALLOWED_KEY);
  } catch {
    // Ignore storage removal failures in restricted browsing modes.
  }
}

// Extracts the display email from a local JWT access token's payload without verifying or logging the token (#13412).
export function emailFromAccessToken(token: string | null | undefined): string | null {
  if (typeof token !== 'string' || token === '') return null;
  const raw = jwtClaims(token)?.['email'];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    trimmed === '' ||
    trimmed.length > 254 ||
    !trimmed.includes('@') ||
    /\s/.test(trimmed) ||
    [...trimmed].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)
  ) {
    return null;
  }
  return trimmed;
}

const POST_LOGOUT_LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
let postLogoutRedirectPending = false;

export function isPostLogoutRedirectPending(): boolean {
  return postLogoutRedirectPending;
}

export function setPostLogoutRedirectPending(pending: boolean): void {
  postLogoutRedirectPending = pending;
}

// Guards against browser Back / bfcache restore showing a signed-out screen after a post-logout redirect (#12672).
export function handlePostLogoutPageShow(
  event: { persisted: boolean },
  deps: { replace?: (url: string) => void; storage?: HostedStorage | null } = {},
): boolean {
  if (!event.persisted || !postLogoutRedirectPending) return false;
  postLogoutRedirectPending = false;
  markOauthSignedOut(deps.storage);
  const replace = deps.replace ?? ((url: string) => window.location.replace(url));
  replace('/login');
  return true;
}

// Returns the validated post-logout redirect URL when AUTH_SIGN_IN=oauth has AUTH_POST_LOGOUT_URL configured and
// the sign-out is not keeping a pending invite (#12672). Returns null otherwise (self-hosted fallback to /login).
export function resolvePostLogoutUrl(
  config: { signIn?: 'form' | 'oauth' | undefined; oauthSignIn?: OauthSignInConfig | null | undefined },
  options: { keepInvite?: boolean | undefined } = {},
): string | null {
  if (options.keepInvite) return null;
  if (config.signIn !== 'oauth') return null;
  const raw = config.oauthSignIn?.postLogoutUrl;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.length > 2048 || [...trimmed].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && POST_LOGOUT_LOCAL_HOSTS.has(parsed.hostname))) {
      return null;
    }
    if (parsed.username !== '' || parsed.password !== '' || parsed.hash !== '' || trimmed.includes('#')) return null;
    return trimmed;
  } catch {
    return null;
  }
}

export function isOauthSignupSearch(search: string | null | undefined): boolean {
  if (!search) return false;
  return new URLSearchParams(search).get('mode') === 'signup';
}

export function isForcedAutoOauthSearch(search: string | null | undefined): boolean {
  if (!search) return false;
  const params = new URLSearchParams(search);
  return params.get('mode') !== 'signup' && params.get('auto') === '1';
}

// Removes the one-shot `auto` intent marker before navigating away to the IdP so browser Back lands on /login
// without `auto=1` and the tab-scoped loop guard stops any bounce-back.
export function stripAutoQueryParam(pathname: string, search: string, hash = ''): string | null {
  if (!search) return null;
  const params = new URLSearchParams(search);
  if (!params.has('auto')) return null;
  params.delete('auto');
  const qs = params.toString();
  return `${pathname}${qs ? `?${qs}` : ''}${hash}`;
}

export function shouldAutoRedirectOauthLogin(opts: {
  hasOauth: boolean;
  hasCallback: boolean;
  search?: string;
  storage?: HostedStorage | null;
  now?: () => number;
}): boolean {
  if (!opts.hasOauth || opts.hasCallback) return false;
  // On mode=signup (#13150), show the Ludy sign-up card with provider context and LegalConsent first.
  if (isOauthSignupSearch(opts.search)) return false;
  // After signing out from an ACCOUNT_NOT_ALLOWED refusal (#13412), never auto-redirect back into OAuth:
  // stay on /login with switch-account guidance until the user explicitly starts a new sign-in.
  if (hasOauthAccountNotAllowedHold(opts.storage)) return false;
  // An explicit ?auto=1 click from ludy.vn / ludy.so overrides stale sign-out and recent-attempt holds.
  if (isForcedAutoOauthSearch(opts.search)) return true;
  return (
    !hasOauthSignedOutHold(opts.storage) &&
    !hasRecentOauthLoginAttempt({
      ...(opts.storage !== undefined ? { storage: opts.storage } : {}),
      ...(opts.now !== undefined ? { now: opts.now } : {}),
    })
  );
}

// Redirects /login straight to the identity provider before AuthPage renders (#7064), pausing briefly so the browser
// completes navigation without flashing the fallback login card.
export async function maybeRedirectOauthLoginBeforeLoad(deps: {
  oauth: OauthSignInConfig | null;
  hasCallback: boolean;
  hasSession: () => Promise<boolean>;
  origin: string;
  pathname?: string;
  search?: string;
  hash?: string;
  replaceUrl?: (url: string) => void;
  returnPath?: string;
  storage?: HostedStorage | null;
  now?: () => number;
  assign: (url: string) => void;
  desktopRedirectUri?: string | null | undefined;
  waitForNavigation?: () => Promise<void>;
  onFailure?: () => void;
}): Promise<'redirected' | 'skipped' | 'failed'> {
  if (!deps.oauth) return 'skipped';
  if (isPostLogoutRedirectPending()) return 'skipped';
  if (await deps.hasSession()) return 'skipped';
  if (
    !shouldAutoRedirectOauthLogin({
      hasOauth: true,
      hasCallback: deps.hasCallback,
      ...(deps.search !== undefined ? { search: deps.search } : {}),
      ...(deps.storage !== undefined ? { storage: deps.storage } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    })
  ) {
    return 'skipped';
  }
  const storage = deps.storage !== undefined ? deps.storage : defaultSessionStorage();
  if (!storage) {
    deps.onFailure?.();
    return 'failed';
  }
  if (isForcedAutoOauthSearch(deps.search)) {
    clearOauthSignedOut(storage);
    clearOauthLoginAttempt(storage);
    const stripped = stripAutoQueryParam(deps.pathname ?? '/login', deps.search ?? '', deps.hash ?? '');
    if (stripped !== null) {
      try {
        deps.replaceUrl?.(stripped);
      } catch {
        // Ignore history.replaceState failures in restricted browsing modes.
      }
    }
  }
  markOauthLoginAttempt({ storage, ...(deps.now ? { now: deps.now } : {}) });
  clearOauthMfaAttempt(storage);
  clearOauthSignedOut(storage);
  try {
    const url = await startOauthLogin(deps.oauth, {
      origin: deps.origin,
      returnPath: deps.returnPath ?? '/',
      storage,
      ...(deps.desktopRedirectUri !== undefined ? { desktopRedirectUri: deps.desktopRedirectUri } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    });
    deps.assign(url);
    await (deps.waitForNavigation ? deps.waitForNavigation() : new Promise<void>((resolve) => setTimeout(resolve, OAUTH_REDIRECT_SETTLE_MS)));
    return 'redirected';
  } catch {
    clearOauthLoginAttempt(storage);
    deps.onFailure?.();
    return 'failed';
  }
}
// What a code may look like on the way back: a one-time token, never more than this and never anything but these characters.
const CODE_PATTERN = /^[A-Za-z0-9._~-]{16,512}$/;
const STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

interface Pending {
  state: string;
  verifier: string;
  redirectUri: string;
  startedAt: number;
  returnPath: string;
}

export type OauthResult = { ok: true; accessToken: string; refreshToken: string; returnPath: string } | { ok: false; reason: HostedFailure };

export function oauthRedirectUri(origin: string, desktopRedirectUri?: string | null | undefined): string {
  return resolveOauthRedirectUri(origin, desktopRedirectUri);
}

// Starts a sign-in: keeps what the callback needs, and returns the address of the provider's authorize endpoint.
export async function startOauthLogin(
  config: OauthSignInConfig,
  deps: {
    origin: string;
    returnPath: string;
    storage: HostedStorage;
    now?: () => number;
    token?: () => string;
    prompt?: 'login' | 'select_account';
    desktopRedirectUri?: string | null | undefined;
  },
): Promise<string> {
  const token = deps.token ?? randomToken;
  const state = token();
  const verifier = token();
  const redirectUri = resolveOauthRedirectUri(deps.origin, deps.desktopRedirectUri);
  const pending: Pending = { state, verifier, redirectUri, startedAt: (deps.now ?? Date.now)(), returnPath: safeReturnPath(deps.returnPath) };
  deps.storage.setItem(OAUTH_STORAGE_KEY, JSON.stringify(pending));
  // Built from the endpoint alone: nothing already in its query can stand in for a parameter set here.
  const target = new URL(config.authorizeUrl);
  target.search = '';
  target.searchParams.set('response_type', 'code');
  target.searchParams.set('client_id', config.clientId);
  target.searchParams.set('redirect_uri', redirectUri);
  target.searchParams.set('scope', OAUTH_SCOPE);
  target.searchParams.set('state', state);
  target.searchParams.set('code_challenge', await pkceChallenge(verifier));
  target.searchParams.set('code_challenge_method', 'S256');
  if (deps.prompt) target.searchParams.set('prompt', deps.prompt);
  return target.toString();
}

export interface OauthCallback {
  code: string | null;
  state: string | null;
  denied: boolean;
}

// The callback's parameters, when this address is the sign-in's return; null for every other address. The caller takes them out
// of the address bar before anything else reads it.
export function readOauthCallback(location: Pick<Location, 'pathname' | 'search'>): OauthCallback | null {
  if (location.pathname !== OAUTH_CALLBACK_PATH) return null;
  const params = new URLSearchParams(location.search);
  return { code: params.get('code'), state: params.get('state'), denied: params.has('error') };
}

function readPending(storage: HostedStorage): Pending | null {
  let raw: string | null = null;
  try {
    raw = storage.getItem(OAUTH_STORAGE_KEY);
  } catch {
    return null;
  } finally {
    // Gone before it is used: the verifier is never kept past its one callback, whatever happens next.
    try {
      storage.removeItem(OAUTH_STORAGE_KEY);
    } catch {
      // A storage that refuses a removal has refused the write too, so nothing was kept.
    }
  }
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as Partial<Pending>;
    if (typeof value.state !== 'string' || typeof value.verifier !== 'string' || typeof value.redirectUri !== 'string' || typeof value.startedAt !== 'number') return null;
    return { state: value.state, verifier: value.verifier, redirectUri: value.redirectUri, startedAt: value.startedAt, returnPath: safeReturnPath(typeof value.returnPath === 'string' ? value.returnPath : '/') };
  } catch {
    return null;
  }
}

// The payload of a JWT, decoded and not verified; null when it is not one.
export function jwtClaims(token: string): Record<string, unknown> | null {
  const part = token.split('.')[1];
  if (!part || token.split('.').length !== 3) return null;
  try {
    const base64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const bytes = Uint8Array.from(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')), (c) => c.charCodeAt(0));
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function formBody(fields: Record<string, string>): string {
  return new URLSearchParams(fields).toString();
}

const TOKEN_REQUEST = { credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer' } as const;
const FORM_HEADERS = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };

// Reads a token endpoint answer: a JSON object with an access and a refresh token, the access token issued to this client.
async function readTokens(response: Response, clientId: string): Promise<{ accessToken: string; refreshToken: string; expiresIn: number | null } | null> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return null;
  }
  const { access_token: accessToken, refresh_token: refreshToken, token_type: tokenType, expires_in: expiresIn } = (body ?? {}) as Record<string, unknown>;
  if (typeof accessToken !== 'string' || accessToken === '' || accessToken.length > 8192) return null;
  if (typeof refreshToken !== 'string' || refreshToken === '' || refreshToken.length > 1024) return null;
  if (tokenType !== undefined && (typeof tokenType !== 'string' || tokenType.toLowerCase() !== 'bearer')) return null;
  // A token for another client is not this app's sign-in, whatever answered with it.
  const claimed = jwtClaims(accessToken)?.['client_id'];
  if (typeof claimed !== 'string' || claimed.toLowerCase() !== clientId.toLowerCase()) return null;
  return { accessToken, refreshToken, expiresIn: typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : null };
}

// Redeems the code the callback brought. Every refusal is one of HostedFailure; none says more to the user than "did not complete".
export async function completeOauthLogin(
  callback: OauthCallback,
  deps: {
    config: OauthSignInConfig;
    origin: string;
    storage: HostedStorage;
    fetchFn: typeof fetch;
    now?: () => number;
    desktopRedirectUri?: string | null | undefined;
  },
): Promise<OauthResult> {
  const pending = readPending(deps.storage);
  if (!pending) return { ok: false, reason: 'missing' };
  if ((deps.now ?? Date.now)() - pending.startedAt > OAUTH_MAX_AGE_MS || pending.startedAt > (deps.now ?? Date.now)() + 60_000) return { ok: false, reason: 'expired' };
  if (callback.denied) return { ok: false, reason: 'denied' };
  if (!callback.state || !STATE_PATTERN.test(pending.state) || callback.state !== pending.state) return { ok: false, reason: 'state' };
  if (!callback.code || !CODE_PATTERN.test(callback.code)) return { ok: false, reason: 'code' };
  if (pending.redirectUri !== resolveOauthRedirectUri(deps.origin, deps.desktopRedirectUri)) return { ok: false, reason: 'redirect' };
  let tokens: Awaited<ReturnType<typeof readTokens>>;
  try {
    const response = await deps.fetchFn(deps.config.tokenUrl, {
      method: 'POST',
      headers: FORM_HEADERS,
      body: formBody({ grant_type: 'authorization_code', code: callback.code, code_verifier: pending.verifier, redirect_uri: pending.redirectUri, client_id: deps.config.clientId }),
      ...TOKEN_REQUEST,
    });
    if (!response.ok) return { ok: false, reason: 'exchange' };
    tokens = await readTokens(response, deps.config.clientId);
  } catch {
    return { ok: false, reason: 'exchange' };
  }
  if (!tokens) return { ok: false, reason: 'response' };
  return { ok: true, accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, returnPath: pending.returnPath };
}

// What auth-js reads of a session's user, from the access token's own claims: the refresh at the OAuth token endpoint answers
// tokens only, and auth-js keeps a user with the session.
function userOf(claims: Record<string, unknown>): Record<string, unknown> {
  const issuedAt = typeof claims['iat'] === 'number' ? new Date(claims['iat'] * 1000).toISOString() : new Date().toISOString();
  return {
    id: claims['sub'],
    aud: claims['aud'],
    role: claims['role'],
    email: claims['email'],
    phone: typeof claims['phone'] === 'string' ? claims['phone'] : '',
    app_metadata: claims['app_metadata'] ?? {},
    user_metadata: claims['user_metadata'] ?? {},
    is_anonymous: false,
    created_at: issuedAt,
  };
}

// A `fetch` for auth-js that sends a refresh to the OAuth token endpoint and answers in the shape of Supabase Auth's own: for a
// session of an OAuth client Supabase Auth refuses `POST {authUrl}/token?grant_type=refresh_token` and wants the client id at
// the token endpoint. Every other request goes through unchanged. A refresh whose refresh token the endpoint
// rejects (400 `invalid_grant`) is passed on, so auth-js ends the session; any other refusal is answered 503 and a network
// failure is thrown, so auth-js retries and keeps the session.
export function oauthRefreshFetch(base: typeof fetch, options: { authUrl: string; config: OauthSignInConfig }): typeof fetch {
  const refreshPath = `${new URL(options.authUrl).pathname.replace(/\/+$/, '')}/token`;
  const origin = new URL(options.authUrl).origin;
  const isRefresh = (url: URL, method: string) => method === 'POST' && url.origin === origin && url.pathname === refreshPath && url.searchParams.get('grant_type') === 'refresh_token';
  return async (input, init) => {
    const request = input instanceof Request ? input : null;
    const url = new URL(request?.url ?? String(input), origin);
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
    if (!isRefresh(url, method)) return base(input, init);
    let refreshToken: unknown;
    try {
      const text = typeof init?.body === 'string' ? init.body : request ? await request.clone().text() : '';
      refreshToken = (JSON.parse(text) as { refresh_token?: unknown }).refresh_token;
    } catch {
      refreshToken = undefined;
    }
    if (typeof refreshToken !== 'string' || refreshToken === '') return new Response('{"error":"invalid_request","error_description":"refresh_token is required"}', { status: 400, headers: { 'content-type': 'application/json' } });
    const answer = await base(options.config.tokenUrl, {
      method: 'POST',
      headers: FORM_HEADERS,
      body: formBody({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: options.config.clientId }),
      ...TOKEN_REQUEST,
    });
    if (!answer.ok) {
      // Only a refusal that rejects the refresh token itself ends the session (auth-js removes it on any status it does not
      // retry). A rate limit, a server error, or a client refusal such as `invalid_client` says nothing about the refresh token:
      // answered 503, which auth-js retries and, failing that, keeps the stored session through.
      const error = await answer.clone().json().then((body: unknown) => (body as { error?: unknown } | null)?.error, () => undefined);
      if (answer.status === 400 && error === 'invalid_grant') return answer;
      return new Response('{"error":"temporarily_unavailable","error_description":"the token endpoint did not accept the refresh; try again"}', { status: 503, headers: { 'content-type': 'application/json' } });
    }
    const tokens = await readTokens(answer, options.config.clientId);
    const claims = tokens ? jwtClaims(tokens.accessToken) : null;
    if (!tokens || !claims) return new Response('{"error":"server_error","error_description":"unexpected token response"}', { status: 502, headers: { 'content-type': 'application/json' } });
    return new Response(
      JSON.stringify({
        access_token: tokens.accessToken,
        token_type: 'bearer',
        expires_in: tokens.expiresIn ?? Math.max(1, (typeof claims['exp'] === 'number' ? claims['exp'] : 0) - Math.floor(Date.now() / 1000)),
        refresh_token: tokens.refreshToken,
        user: userOf(claims),
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
}
