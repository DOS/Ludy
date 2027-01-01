import { AuthClient } from '@supabase/auth-js';
import type { Translate } from '../i18n/runtime.ts';
import { apiUrl, serverOrigin } from './api-base.ts';
import { ClientError } from './errors.ts';
import { withInviteToken } from './invite.ts';
import { HOSTED_STORAGE_KEY, completeHostedLogin, readHostedCallback, type HostedCallback, type HostedFailure, type HostedLoginConfig } from './hosted-login.ts';
import {
  OAUTH_STORAGE_KEY,
  completeOauthLogin,
  detectDesktopOauthRedirectUri,
  oauthRefreshFetch,
  readOauthCallback,
  startOauthLogin,
  type OauthCallback,
  type OauthSignInConfig,
} from './oauth-login.ts';
import { isInPersonCeremonyIsolated, isSignCeremonyPathname, subscribeToCeremonyIsolation } from './sign-hash.ts';
import { readMigratedItem, type StorageLike } from './storage-migrate.ts';

export interface PublicConfig {
  authUrl: string;
  authAnonKey: string | null;
  // Sign-in buttons besides email and password (AUTH_OAUTH_PROVIDERS, #2704); absent from an older kernel: none.
  authProviders?: string[];
  // The identity provider's hosted login page and token endpoint (AUTH_HOSTED_LOGIN_*, #2704); null or absent: none.
  hostedLogin?: HostedLoginConfig | null;
  // How people sign in (AUTH_SIGN_IN, #4704): `form` (default; absent from an older kernel) or `oauth`, the identity provider's
  // OAuth App alone, with its endpoints in `oauthSignIn`.
  signIn?: 'form' | 'oauth';
  oauthSignIn?: OauthSignInConfig | null;
  aiEnabled: boolean;
  inboundEnabled: boolean;
  // The server mails invites (SMTP configured).
  mailEnabled: boolean;
  // The modules this deployment runs (CROVE_MODULES); kernel is always one of them.
  modules: string[];
  // presigned: files go to the bucket through a staging upload (plan §7.6); direct: through the kernel.
  uploads?: 'presigned' | 'direct';
  // Active Social video upload ceiling in bytes (#414; defaults to MAX_SOCIAL_VIDEO_BYTES = 500 MiB).
  socialVideoMaxBytes?: number;
  // The server can hand a platform a short-lived URL to fetch a post's images from, even with direct uploads (#2192);
  // older servers send none.
  platformMediaUrls?: boolean;
  // The kernel serves /api/stream (issue #69); without it the screens poll.
  stream?: boolean;
  // The feedback and support link (SUPPORT_URL, issue #310): https: or mailto:, null when the deployment has none.
  supportUrl?: string | null;
  // The Ludy extension ids that may sign in (EXTENSION_IDS, #2740); absent from an older kernel: none.
  extensionIds?: string[];
  // Ludy Desktop sign-in (DESKTOP_SIGN_IN, #4586): on by default; false refuses desktop sign-in requests.
  desktopSignIn?: boolean;
  // Ludy Desktop recording (ADR-0055 slice 3, #4516): off until #2585 legal answers are recorded.
  meetingsDesktopCapture?: boolean;
  // The deployment runs the MCP endpoint (#2975): Settings lists the AI apps connected to the org.
  mcpEnabled?: boolean;
  // External Agent Gateway (DOS Claw) is configured (AGENT_GATEWAY_URL, #5682, #11756); false/absent in standalone self-host mode.
  externalAgentEnabled?: boolean;
  // Automatic coworker provisioning via the External Agent Gateway (#7289); false/absent in standalone self-host mode.
  externalAgentProvisioning?: boolean;
  // Cloudflare Turnstile's site key for the booking form (TURNSTILE_SITE_KEY, #1353); null when the deployment sets none.
  turnstileSiteKey?: string | null;
  // Google Picker for the audio of a Google Meet recording (#3174, ADR-0025 amendment): public browser values of the Google project; null when the deployment sets none.
  googlePicker?: { apiKey: string; appId: string; clientId: string } | null;
  // The product name users see (BRAND_NAME, issue #1040); older servers send none, and "Crove" stands.
  brandName?: string;
  // The terms of service and privacy notice (TERMS_URL, PRIVACY_URL, #688): https: pages, null when unset.
  termsUrl?: string | null;
  privacyUrl?: string | null;
  // The deployment serves the public status page /status (STATUS_FILE, issue #678).
  statusPage?: boolean;
  // The server can look up a tax code in the public registry to prefill a new org (TAX_CODE_LOOKUP_URL, issue #324).
  taxCodeLookup?: boolean;
  // Pluggable enterprise tax-code lookup for CRM/parties (TAX_LOOKUP_PROVIDER, issue #4988 TC1).
  partyTaxLookup?: boolean;
  // Dedicated user-content origin for sandboxed email previews (#541); null or absent falls back to API origin.
  userContentUrl?: string | null;
  // The reconciliation screen may fetch a period's purchase list from the tax portal (TAX_PORTAL_SYNC, issue #325).
  taxPortalSync?: boolean;
  // The offline sandbox channel can be connected (CHANNEL_SANDBOX); `oauth` lists the providers connected through
  // their OAuth dialog that the server has app credentials for.
  bankFeeds?: { sandbox: boolean; tingee?: boolean; sepay?: boolean; wise?: boolean; stripe?: boolean; plaid?: boolean; gocardless?: boolean };
  // The ad platforms the deployment offers (ADR-0040): the offline sandbox.
  ads?: { sandbox: boolean };
  channels?: { sandbox: boolean; bluesky?: boolean; telegram?: boolean; mastodon?: boolean; discord?: boolean; wordpress?: boolean; whatsapp?: boolean; oauth?: string[] };
}

let config: PublicConfig | null = null;
type Client = InstanceType<typeof AuthClient>;
let client: Client | null = null;
let clientIsolated = false;

// In-person counter ceremony tabs must not read or mutate shared workspace tokens in localStorage (#4278, #4394).
const ISOLATED_CEREMONY_STORAGE = {
  getItem: (_key: string): string | null => null,
  setItem: (_key: string, _value: string): void => {},
  removeItem: (_key: string): void => {},
};

export interface LoadConfigOptions {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
}

// A server that restarts answers 502, 503 or 504 through its proxy, or not at all, for a few seconds (#14108).
const CONFIG_RETRY_STATUSES: ReadonlySet<number> = new Set([429, 502, 503, 504]);
const CONFIG_MAX_ATTEMPTS = 4;
const CONFIG_RETRY_BASE_MS = 800;
const CONFIG_TIMEOUT_MS = 10_000;

function configLoadFailed(): ClientError {
  return new ClientError('common.configLoadFailed', (t) => t('common.configLoadFailed'));
}

// One request for the config, given up after CONFIG_TIMEOUT_MS. An answer that is not a config (a proxy's own page or JSON)
// is a failure. `no-store`: a proxy's page kept in the browser cache must not outlive the restart.
async function requestConfig(fetchImpl: typeof fetch, controller: AbortController): Promise<{ config: PublicConfig } | { status: number }> {
  const timer = setTimeout(() => controller.abort(), CONFIG_TIMEOUT_MS);
  try {
    const response = await fetchImpl(apiUrl('/api/config'), { cache: 'no-store', signal: controller.signal });
    if (!response.ok) return { status: response.status };
    const body = (await response.json()) as Partial<PublicConfig> | null;
    if (typeof body?.authUrl !== 'string') throw configLoadFailed();
    return { config: body as PublicConfig };
  } finally {
    clearTimeout(timer);
  }
}

// Whether the server serves a config the app can start with: the same test as loadConfig's, so a reload on "yes" does not
// come back to the reconnect screen. Aborting the controller gives the check up.
export async function serverHasConfig(controller: AbortController): Promise<boolean> {
  try {
    return 'config' in (await requestConfig((input, init) => fetch(input, init), controller));
  } catch {
    return false;
  }
}

// Transient failures are tried again after 800, 1600 and 3200 ms; any other answer fails at once. So does a request that
// timed out: the reconnect screen takes over instead of a blank page for several timeouts. Only a good answer is kept.
export async function loadConfig(options: LoadConfigOptions = {}): Promise<PublicConfig> {
  if (config) return config;
  const fetchImpl: typeof fetch = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const maxAttempts = options.maxAttempts ?? CONFIG_MAX_ATTEMPTS;
  for (let attempt = 1; ; attempt++) {
    const last = attempt >= maxAttempts;
    try {
      const answer = await requestConfig(fetchImpl, new AbortController());
      if ('config' in answer) {
        config = answer.config;
        return config;
      }
      if (last || !CONFIG_RETRY_STATUSES.has(answer.status)) throw configLoadFailed();
    } catch (error) {
      // fetch and a body cut off midway reject with a TypeError; anything else is not a network failure.
      if (last || !(error instanceof TypeError)) throw error;
    }
    await sleep(CONFIG_RETRY_BASE_MS * 2 ** (attempt - 1));
  }
}

export function getConfig(): PublicConfig {
  if (!config) throw new Error('config not loaded');
  return config;
}

export const AUTH_STORAGE_KEY = 'ludy-auth';
export const LEGACY_AUTH_STORAGE_KEY = 'crove-auth';
const AUTH_STATIC_SUFFIXES = ['', '-code-verifier', '-flows-code-verifier'] as const;
const LEGACY_FLOW_PREFIX = `${LEGACY_AUTH_STORAGE_KEY}-flow-`;
const TARGET_FLOW_PREFIX = `${AUTH_STORAGE_KEY}-flow-`;

function migrateAuthPair(store: StorageLike, key: string, legacyKey: string): void {
  if (store.getItem(key) !== null) {
    // Drop any leftover legacy entry so signing out of ludy-auth cannot resurrect an older session.
    if (store.getItem(legacyKey) !== null) store.removeItem?.(legacyKey);
  } else {
    readMigratedItem(store, key, legacyKey);
  }
}

function isCeremonyIsolated(): boolean {
  return clientIsolated || isInPersonCeremonyIsolated();
}

export function migrateAuthStorage(storage?: StorageLike): void {
  if (!storage && isCeremonyIsolated()) return;
  try {
    const store = storage ?? (typeof window === 'undefined' ? undefined : window.localStorage);
    if (!store) return;
    for (const suffix of AUTH_STATIC_SUFFIXES) {
      migrateAuthPair(store, `${AUTH_STORAGE_KEY}${suffix}`, `${LEGACY_AUTH_STORAGE_KEY}${suffix}`);
    }
    const enumerable = store as Partial<Pick<Storage, 'length' | 'key'>>;
    if (typeof enumerable.length === 'number' && typeof enumerable.key === 'function') {
      const legacyFlowKeys: string[] = [];
      for (let i = 0; i < enumerable.length; i++) {
        const key = enumerable.key(i);
        if (key && key.startsWith(LEGACY_FLOW_PREFIX)) legacyFlowKeys.push(key);
      }
      for (const legacyKey of legacyFlowKeys) {
        migrateAuthPair(store, `${TARGET_FLOW_PREFIX}${legacyKey.slice(LEGACY_FLOW_PREFIX.length)}`, legacyKey);
      }
    }
  } catch {
    // Ignore storage access failures in SSR or restricted browsing modes.
  }
}

function disposeAuthClient(target: Client | null): void {
  if (!target || !('dispose' in target) || typeof target.dispose !== 'function') return;
  const dispose = () => {
    try {
      void Promise.resolve(target.dispose()).catch(() => {});
    } catch {
      // Ignore synchronous cleanup errors from test stubs or already-disposed clients.
    }
  };
  dispose();
  const initPromise = (target as unknown as { initializePromise?: Promise<unknown> | null }).initializePromise;
  if (initPromise) {
    void Promise.resolve(initPromise).then(dispose, dispose);
  }
}

subscribeToCeremonyIsolation(() => {
  if (client && !clientIsolated) {
    const prev = client;
    client = null;
    clientIsolated = true;
    disposeAuthClient(prev);
  }
});

const THIRD_PARTY_OAUTH_CALLBACK_RE = /^\/(?:channels|calendar|mail|crm\/mailbox|bank-feed|meetings|marketplace)\/oauth\/[^/]+\/callback\/?$/;

// Third-party integration OAuth callbacks (channels, calendar, mail, CRM rep mailbox, bank feeds, meetings, marketplace)
// carry their own query params (`code`, `error`, `state`) for the callback route to read and scrub; auth-js and settleCallback must not consume them.
export function isThirdPartyOAuthCallbackPathname(pathname: string): boolean {
  return THIRD_PARTY_OAUTH_CALLBACK_RE.test(pathname);
}

export function auth(): Client {
  const isolated = isCeremonyIsolated();
  if (client && clientIsolated === isolated) return client;
  disposeAuthClient(client);
  client = null;
  clientIsolated = isolated;
  const { authUrl, authAnonKey, oauthSignIn } = getConfig();
  if (!isolated) migrateAuthStorage();
  const plainFetch: typeof fetch = (input, init) => fetch(input, init);
  // The identity provider's OAuth App (#4704): its sessions are refreshed at the OAuth token endpoint with the client id.
  const baseFetch: typeof fetch = oauthSignIn ? oauthRefreshFetch(plainFetch, { authUrl: new URL(authUrl, serverOrigin(true)).toString(), config: oauthSignIn }) : plainFetch;
  client = new AuthClient({
    url: authUrl,
    headers: authAnonKey ? { apikey: authAnonKey, Authorization: `Bearer ${authAnonKey}` } : {},
    storageKey: isolated ? `${AUTH_STORAGE_KEY}-ceremony-isolated` : AUTH_STORAGE_KEY,
    ...(isolated ? { storage: ISOLATED_CEREMONY_STORAGE } : {}),
    // A sign-up from an accept link carries the invite token for the proxy's sign-up policy (#563);
    // isolated in-person ceremony tabs skip it so they cannot read workspace invite storage.
    fetch: isolated ? baseFetch : withInviteToken(baseFetch, new URL(authUrl, serverOrigin(true)).origin),
    // Email links (confirmation, recovery) come back with a one-time code that only this browser can exchange.
    flowType: 'pkce',
    autoRefreshToken: !isolated,
    persistSession: !isolated,
    detectSessionInUrl: !isolated && !(typeof window !== 'undefined' && isThirdPartyOAuthCallbackPathname(window.location.pathname)),
  });
  return client;
}

// With the identity provider's OAuth App as the only way in (AUTH_SIGN_IN=oauth, #4704) the password is the provider's: this
// app has no sign-up, reset or password change, so /reset-password (reached from a recovery link, or typed by a signed-in
// person) goes back to the app instead of calling updateUser.
export function passwordResetBlocked(): boolean {
  return getConfig().signIn === 'oauth';
}

// Active OAuth App sign-in configuration when the deployment signs in through a remote identity provider (#4704, #6650).
export function oauthSignInConfig(): OauthSignInConfig | null {
  return config?.oauthSignIn ?? null;
}

// Redirects the browser to the identity provider's OAuth authorize endpoint with `prompt=login` so the provider handles
// two-factor verification or step-up directly (#6650): Supabase Auth refuses `/auth/v1/factors/*` for OAuth client access tokens.
export async function redirectOauthMfa(returnPath?: string): Promise<void> {
  const oauth = oauthSignInConfig();
  if (!oauth) throw new Error('oauthSignIn is not configured');
  const next = returnPath ?? `${window.location.pathname}${window.location.search}`;
  const url = await startOauthLogin(oauth, {
    origin: window.location.origin,
    returnPath: next,
    storage: window.sessionStorage,
    prompt: 'login',
    desktopRedirectUri: detectDesktopOauthRedirectUri(),
  });
  window.location.assign(url);
}

export async function accessToken(): Promise<string | null> {
  if (isCeremonyIsolated()) return null;
  const { data } = await auth().getSession();
  return data.session?.access_token ?? null;
}

// True when the session is signed in with a password only but the user has a verified second factor.
export async function needsSecondFactor(): Promise<boolean> {
  if (isCeremonyIsolated()) return false;
  // Under OAuth App sign-in (AUTH_SIGN_IN=oauth, owner decision 2026-12-07), the identity provider owns sign-in
  // and login-time 2FA: never gate app entry on /mfa or bounce back to the provider on an aal1 token.
  // Server-side R3 step-up (STEP_UP_REQUIRED) stays enforced in the kernel.
  if (config?.signIn === 'oauth' && config.oauthSignIn) return false;
  const { data } = await auth().mfa.getAuthenticatorAssuranceLevel();
  return data?.currentLevel === 'aal1' && data.nextLevel === 'aal2';
}

// The same question, asked of the server when the session's answer is no (#345). The session keeps the factors the
// user had when it was issued, so a factor enabled since on another device is missing there until the token refreshes.
// /mfa asks this one: on the cached answer it would send that user back to the app, whose next request the kernel
// refuses with MFA_REQUIRED, which opens /mfa again, page load after page load. For the same reason a failed answer
// throws (the router shows its error page) instead of counting as "no factor".
export async function needsSecondFactorNow(clientArg?: Pick<Client, 'mfa'>): Promise<boolean> {
  if (isCeremonyIsolated()) return false;
  if (config?.signIn === 'oauth' && config.oauthSignIn) return false;
  const activeClient = clientArg ?? auth();
  const { data, error } = await activeClient.mfa.getAuthenticatorAssuranceLevel();
  if (error) throw error;
  if (data?.currentLevel !== 'aal1') return false;
  if (data.nextLevel === 'aal2') return true;
  // OAuth client access tokens cannot call Supabase Auth's `/factors` endpoint (403, #6650); rely on the token's own aal claims.
  if (config?.oauthSignIn) return false;
  const factors = await activeClient.mfa.listFactors();
  if (factors.error) throw factors.error;
  return (factors.data?.all ?? []).some((factor) => factor.status === 'verified');
}

// The second-factor code this tab is verifying (enabling a factor, a step-up or the /mfa challenge). Once the server
// has verified it, a request sent just before with the old session comes back MFA_REQUIRED, before or after this tab
// has saved the new session; the answer waits for the verification to settle (#1611).
// It keeps only when the verification settles, not its result (the session).
let verifying: Promise<void> = Promise.resolve();

// Used by non-OAuth (form/self-host) deployments where Supabase Auth accepts `/factors/*` calls. OAuth App deployments
// (#6650) cannot call `/factors/*` with an OAuth client access token and redirect to the provider (`redirectOauthMfa`) instead;
// the refresh below stays as a fallback if this helper is ever invoked on an OAuth session.
export function verifySecondFactor(params: { factorId: string; code: string }, client: Pick<Client, 'mfa'> = auth()) {
  const verified = client.mfa.challengeAndVerify(params);
  const result: typeof verified = verified.then(async (answer) => {
    if (!answer.error && !isCeremonyIsolated() && config?.oauthSignIn) await auth().refreshSession().catch(() => undefined);
    return answer;
  });
  verifying = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

// Whether a request refused with MFA_REQUIRED means the session still owes its second factor, or only that it was sent
// before the factor this tab verified meanwhile: the refused screen stays, its next request carries the new session.
// Each step is waited for MFA_WAIT_MS at most: a verification that never answers leaves the session to decide as it
// is, and a check that never answers counts as owed, so /mfa opens.
export const MFA_WAIT_MS = 10_000;

function within<T>(promise: Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([promise, new Promise<T>((resolve) => (timer = setTimeout(() => resolve(fallback), MFA_WAIT_MS)))]).finally(() =>
    clearTimeout(timer),
  );
}

export async function secondFactorStillOwed(client: Pick<Client, 'mfa'> = auth()): Promise<boolean> {
  await within(verifying, undefined);
  return within(needsSecondFactorNow(client), true);
}

// What a request refused with MFA_REQUIRED leads to (#1611, #1912): the challenge when the session still owes its second
// factor, or a failed check; otherwise the refused requests go again, now with the session this tab has verified. A
// burst sent just before this tab saved that session would otherwise keep its error on screen: such as the refresh the
// invalidation stream asks for when the server closes it because the factor was verified (reason 'mfa'), whose queries
// do not retry an MFA refusal by themselves. Once per MFA_RETRY_GAP_MS: a server that keeps refusing what this tab sees
// as verified gets no loop of retries, and the error stays on screen as before.
export const MFA_RETRY_GAP_MS = 5_000;

export async function afterMfaRefusal(deps: {
  stillOwed: () => Promise<boolean>;
  openChallenge: () => void;
  retryRefused: () => void;
  lastRetry: { at: number };
  now?: () => number;
}): Promise<void> {
  const owed = await deps.stillOwed().catch(() => true);
  if (owed) {
    deps.openChallenge();
    return;
  }
  const now = (deps.now ?? Date.now)();
  if (now - deps.lastRetry.at < MFA_RETRY_GAP_MS) return;
  deps.lastRetry.at = now;
  deps.retryRefused();
}

// Supabase Auth error codes with a message of their own; any other error shows the server's message.
const AUTH_ERRORS = [
  'invalid_credentials',
  'user_already_exists',
  'email_not_confirmed',
  'weak_password',
  'same_password',
  'over_email_send_rate_limit',
  'over_request_rate_limit',
  'otp_expired',
  'flow_state_expired',
  'flow_state_not_found',
  'bad_code_verifier',
  'mfa_verification_failed',
  'mfa_challenge_expired',
  'insufficient_aal',
  'signup_not_allowed',
  'signup_method_not_allowed',
  'signup_disabled',
  // A provider sign-in that did not complete (the return from the provider's page).
  'identity_already_exists',
  'provider_email_needs_verification',
  'unexpected_failure',
  'oauth_provider_not_supported',
  'bad_oauth_callback',
  'bad_oauth_state',
  // The hosted login page's or the OAuth App's return did not complete (hosted-login.ts, oauth-login.ts); one message for every reason.
  'hosted_login_failed',
  'oauth_login_failed',
] as const;
type AuthErrorCode = (typeof AUTH_ERRORS)[number];

function knownCode(code: string | undefined): AuthErrorCode | null {
  return AUTH_ERRORS.find((c) => c === code) ?? null;
}

// What a screen keeps of a Supabase Auth error: the code when the SPA words it, else the server's message.
// It is put in words at render (authErrorText), so a language switch rewords it.
export type AuthFailure = { code: AuthErrorCode } | { message: string };

export function authFailure(error: { code?: string | undefined; message: string }): AuthFailure {
  const code = knownCode(error.code);
  return code ? { code } : { message: error.message };
}

export function authErrorText(failure: AuthFailure, t: Translate): string {
  return 'code' in failure ? t(`auth.errors.${failure.code}`) : failure.message;
}

// What happened to an email link (confirmation or recovery) the app was opened with, shown once on the sign-in page.
// Kept as a code, so the page shows it in the language it renders in.
export type CallbackNotice = { error: true; code: AuthErrorCode | null } | { error: false };
let callbackNotice: CallbackNotice | null = null;

// Runs once at startup, before the router reads the URL. A failed link lands here with Supabase Auth's error.
// A recovery link always opens the new-password screen, even if Supabase Auth redirected it elsewhere.
// The hosted login's return (#2704) is read and taken out of the address bar before anything else runs, before the config is
// fetched and before auth-js is created: auth-js reads `code` from the address on creation and would try to redeem it as its
// own PKCE code, and the one-time code must not stay in the address bar or the history whatever happens next. main.tsx calls
// this first; settleCallback calls it again, which finds nothing more.
// The identity provider's OAuth App (#4704) returns the same way, to its own path, and is held the same way.
let capturedHosted: HostedCallback | null = null;
let capturedOauth: OauthCallback | null = null;

function stripAuthCallbackParamsFromUrl(url: URL): string {
  // The one-time code and any error leave the address bar and history; a leaked code could still be exchanged.
  for (const key of ['code', 'error', 'error_code', 'error_description']) url.searchParams.delete(key);
  if (/(^#|&)(error|error_code|error_description)=/.test(url.hash)) url.hash = '';
  return `${url.pathname}${url.search}${url.hash}`;
}

export function captureHostedCallback(): void {
  // Scrub stray OAuth code/error parameters on /-/sign (including ?in_person=1 tabs) so shared devices
  // never keep an exchangeable authorization code in the address bar or history, without booting auth().
  if (typeof window !== 'undefined' && isSignCeremonyPathname(window.location.pathname)) {
    const target = stripAuthCallbackParamsFromUrl(new URL(window.location.href));
    if (target !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
      window.history.replaceState(null, '', target);
    }
    return;
  }
  if (isCeremonyIsolated()) return;
  const callback = readHostedCallback(window.location);
  const oauth = callback ? null : readOauthCallback(window.location);
  if (!callback && !oauth) return;
  capturedHosted = callback;
  capturedOauth = oauth;
  window.history.replaceState(null, '', '/');
}

// The attempt is over without a redeem (the app could not start, or the deployment has no hosted login): nothing is kept.
export function discardHostedLogin(): void {
  capturedHosted = null;
  capturedOauth = null;
  try {
    window.sessionStorage.removeItem(HOSTED_STORAGE_KEY);
    window.sessionStorage.removeItem(OAUTH_STORAGE_KEY);
  } catch {
    // A storage that refuses a removal kept nothing.
  }
}

export async function settleCallback(): Promise<void> {
  if (isCeremonyIsolated()) return;
  captureHostedCallback();
  const hosted = capturedHosted;
  const oauth = capturedOauth;
  capturedHosted = null;
  capturedOauth = null;
  const thirdPartyOAuth = isThirdPartyOAuthCallbackPathname(window.location.pathname);
  let recovery = false;
  const { data: listener } = auth().onAuthStateChange((event: string) => {
    if (event === 'PASSWORD_RECOVERY') recovery = true;
  });
  let error: Awaited<ReturnType<ReturnType<typeof auth>['initialize']>>['error'];
  try {
    ({ error } = await auth().initialize());
  } catch (thrown) {
    // The start-up stops here: a hosted login's stored attempt is not left behind.
    if (hosted || oauth) discardHostedLogin();
    throw thrown;
  } finally {
    listener.subscription.unsubscribe();
  }
  if (thirdPartyOAuth) return;
  const url = new URL(window.location.href);
  const hadCode = url.searchParams.has('code');
  const strippedTarget = stripAuthCallbackParamsFromUrl(url);
  const target = recovery && !passwordResetBlocked() ? '/reset-password' : strippedTarget;
  if (target !== `${window.location.pathname}${window.location.search}${window.location.hash}`) window.history.replaceState(null, '', target);
  if (hosted) {
    const failure = await redeemHosted(hosted);
    if (failure) callbackNotice = { error: true, code: 'hosted_login_failed' };
    return;
  }
  if (oauth) {
    const failure = await redeemOauth(oauth);
    if (failure) callbackNotice = { error: true, code: 'oauth_login_failed' };
    return;
  }
  if (error) {
    // The message can come from the link's error_description, which anyone can write: show known codes only.
    callbackNotice = { error: true, code: knownCode((error as { details?: { code?: string } }).details?.code ?? error.code) };
  } else if (hadCode && !(await accessToken())) {
    // Supabase Auth accepted the link, but the one-time code belongs to another browser (PKCE).
    callbackNotice = { error: false };
  }
}

// Redeems the hosted login's code and signs this browser in with the session it returns; the failure, or null. The tab is
// left on the path the login started from.
export async function redeemHosted(callback: HostedCallback): Promise<HostedFailure | 'session' | null> {
  const hostedConfig = getConfig().hostedLogin;
  if (!hostedConfig) {
    discardHostedLogin();
    return 'missing';
  }
  const result = await completeHostedLogin(callback, { config: hostedConfig, origin: window.location.origin, storage: window.sessionStorage, fetchFn: (input, init) => fetch(input, init) });
  if (!result.ok) return result.reason;
  try {
    const { error } = await auth().setSession({ access_token: result.accessToken, refresh_token: result.refreshToken });
    if (error) return 'session';
  } catch {
    // A token that is not a JWT makes auth-js throw rather than answer an error; either way no session was made.
    return 'session';
  }
  window.history.replaceState(null, '', result.returnPath);
  return null;
}

// The same for the identity provider's OAuth App (#4704): redeems the code at its token endpoint, signs this browser in with the
// tokens it returns and leaves the tab on the path the sign-in started from; the failure, or null.
export async function redeemOauth(callback: OauthCallback): Promise<HostedFailure | 'session' | null> {
  const oauthConfig = getConfig().oauthSignIn;
  if (!oauthConfig) {
    discardHostedLogin();
    return 'missing';
  }
  const result = await completeOauthLogin(callback, {
    config: oauthConfig,
    origin: window.location.origin,
    storage: window.sessionStorage,
    fetchFn: (input, init) => fetch(input, init),
    desktopRedirectUri: detectDesktopOauthRedirectUri(),
  });
  if (!result.ok) return result.reason;
  try {
    const { error } = await auth().setSession({ access_token: result.accessToken, refresh_token: result.refreshToken });
    if (error) return 'session';
  } catch {
    return 'session';
  }
  window.history.replaceState(null, '', result.returnPath);
  return null;
}

export function peekCallbackNotice(): CallbackNotice | null {
  return callbackNotice;
}

export function setCallbackNotice(notice: CallbackNotice | null): void {
  callbackNotice = notice;
}

export function callbackNoticeText(notice: CallbackNotice, t: Translate): string {
  if (!notice.error) return t('auth.linkVerified');
  return notice.code ? t(`auth.errors.${notice.code}`) : t('auth.linkInvalid');
}

export function clearCallbackNotice(): void {
  callbackNotice = null;
}
