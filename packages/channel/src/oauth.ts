// Connecting an account through the provider's OAuth dialog (Social plan §3.5, step S6.1). The API starts an attempt
// (a single-use state, and a PKCE verifier where the provider supports it), sends the browser to `authorizeUrl`, and
// finishes it with the code the provider hands back: `exchange` turns the code into the accounts the grant covers,
// each with the token the kernel seals. Only the OAuth routes and jobs call connectors; command handlers never do
// network I/O.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import type { ConnectedAccount, ConnectorProviderId } from './index.ts';

export interface AuthorizeInput {
  state: string;
  redirectUri: string;
  // S256 challenge of the attempt's verifier; null when the connector does not use PKCE.
  codeChallenge: string | null;
  // Facebook Pages (CV2, #2307): the member ticked "also read and answer comments" on the Channels screen, so the dialog asks for the
  // comment-reading and webhook-subscription permissions besides the publishing ones.
  comments?: boolean;
}

export interface ExchangeInput {
  code: string;
  redirectUri: string;
  codeVerifier: string | null;
  // Meta ads, the reading connection only (ADR-0043, #2294): the org's switch for running ads is on, so a token that also holds a
  // permission to change campaigns is accepted and its full set of permissions recorded. Left out, such a token is refused. Every
  // other connector ignores it.
  spendScopesAllowed?: boolean;
  // The "also read and answer comments or replies" choice the member made when the attempt began (#3140), read back from the
  // attempt's own state, which the database matched before the exchange. A connector that records what the choice allowed
  // (Threads: the reply permission) records it only when this is true. Left out: not chosen.
  comments?: boolean;
  // When true, connectors that register webhook subscriptions during exchange skip them here so the caller can invoke
  // subscribe() only for the accounts the user selected (#9012).
  deferSubscribe?: boolean;
}

export interface OAuthConnector {
  readonly provider: ConnectorProviderId;
  readonly pkce: boolean;
  authorizeUrl(input: AuthorizeInput): string;
  // The accounts the grant covers (a Facebook login covers every Page the user picked in Meta's dialog). Throws
  // ConnectorError for a provider answer; never puts a token or the code in the error.
  exchange(input: ExchangeInput): Promise<ConnectedAccount[]>;
  // Optional post-selection webhook subscription used when exchange() ran with deferSubscribe (#9012).
  subscribe?(account: ConnectedAccount): Promise<void>;
  // Optional batch session factory for subscribe() so a connector can reuse resolved credentials across accounts.
  subscribeSession?(): (account: ConnectedAccount) => Promise<void>;
}

// invalid_grant: the code was refused (used, expired, or issued to another redirect); denied: the user or the app
// lacks a permission the connector needs; provider: the provider failed or answered something unexpected.
export type ConnectorErrorKind = 'invalid_grant' | 'denied' | 'provider';

export class ConnectorError extends Error {
  readonly kind: ConnectorErrorKind;
  readonly code: string | undefined;
  constructor(kind: ConnectorErrorKind, message: string, code?: string) {
    super(message);
    this.name = 'ConnectorError';
    this.kind = kind;
    this.code = code;
  }
}

const base64url = (bytes: Buffer) => bytes.toString('base64url');
// 7-byte domain tag in bytes[24..30] plus 1 flag byte in bytes[31] (leaving 24 random bytes = 192 bits of entropy):
// an untagged 32-byte random state begun before this deploy has only a 2^-64 chance of matching, so it fails closed.
const OAUTH_COMMENTS_TAG = Buffer.from('LudyCmt', 'ascii');

// A fresh attempt: the state for the provider, its hash for the database, and a PKCE pair when asked for. The member's
// "also read comments" choice (#3140) rides in the state's last 8 bytes (7-byte tag + flag byte; the first 24 bytes are
// random): the finish route trusts it only after the database matched the state's hash to an attempt this org began, and
// a state with another flag byte has another hash, so it cannot be flipped on the way back.
export function newOAuthAttempt(
  pkce: boolean,
  options: { comments?: boolean } = {},
): { state: string; stateHash: string; codeVerifier: string | null; codeChallenge: string | null } {
  const bytes = randomBytes(32);
  OAUTH_COMMENTS_TAG.copy(bytes, 24);
  bytes[31] = options.comments ? 1 : 0;
  const state = base64url(bytes);
  const codeVerifier = pkce ? base64url(randomBytes(48)) : null;
  return { state, stateHash: oauthStateHash(state), codeVerifier, codeChallenge: codeVerifier ? base64url(createHash('sha256').update(codeVerifier).digest()) : null };
}

// The "also read comments" choice an attempt began with (#3140), from its state; call it only on a state the database has consumed.
export function oauthStateComments(state: string | null | undefined): boolean {
  if (typeof state !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(state)) return false;
  const bytes = Buffer.from(state, 'base64url');
  return bytes.length === 32 && base64url(bytes) === state && bytes.subarray(24, 31).equals(OAUTH_COMMENTS_TAG) && bytes[31] === 1;
}

export function oauthStateHash(state: string): string {
  return `sha256:${createHash('sha256').update(state).digest('hex')}`;
}

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

// The provider call a job is making (#382): once the job gives up on it (its timeout), every request the adapter still
// makes in that call is aborted, so nothing reaches the platform after the job recorded the outcome as unknown.
const callScope = new AsyncLocalStorage<AbortSignal>();

export function withCallSignal<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  return callScope.run(signal, run);
}

// A request's own timeout, joined with the call's signal when there is one.
export function requestSignal(own: AbortSignal): AbortSignal {
  const call = callScope.getStore();
  return call ? AbortSignal.any([own, call]) : own;
}

// fetch limited to the hosts a connector or publisher talks to, with a timeout. A redirect is not followed: an
// allowlisted host could otherwise hand the request (and its bearer token) to another one.
export function allowlistedFetch(hosts: readonly string[], fetchImpl: Fetch = fetch, timeoutMs = 15_000): Fetch {
  const allowed = new Set(hosts);
  return async (input, init) => {
    const url = new URL(input);
    if (url.protocol !== 'https:' || !allowed.has(url.hostname)) throw new Error(`host not allowed for this channel: ${url.hostname}`);
    return fetchImpl(url.toString(), { ...init, redirect: 'manual', signal: requestSignal(init?.signal ?? AbortSignal.timeout(timeoutMs)) });
  };
}
