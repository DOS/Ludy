// SPDX-License-Identifier: AGPL-3.0-only
// X Ads v12 write connection and refresher (ADR-0043, #8085): OAuth 2.0 Authorization Code with PKCE on api.x.com
// and read-only account discovery on ads-api.x.com under provider `xwrite_ads` (paired with `x_ads`).
// Each deployment configures its own X developer app (CHANNEL_X_ADS_WRITE_CLIENT_ID and CHANNEL_X_ADS_WRITE_CLIENT_SECRET),
// kept separate from x_ads (read-only) and Social posting (CHANNEL_X_*).
//
// This file makes no campaign/ad mutation calls: only OAuth token exchange/refresh on api.x.com/2/oauth2/token
// and GET /12/accounts on ads-api.x.com. Shared pure helpers (Decimal micro-currency conversion, composite object id
// encoding/parsing, secret parsing, and code-only HTTP error mapping) also live here for the write-side adapters.
import { createHmac } from 'node:crypto';
import { Decimal } from 'decimal.js';
import type { AuthorizeInput, ConnectedAccount, ExchangeInput, Fetch, OAuthConnector, Refresher } from '@ludy/channel';
import { ConnectorError } from '@ludy/channel';
import { AdPlatformError, type AdPlatformAccount } from './index.ts';
import { X_ACCOUNT_ID, X_ADS_API_VERSION, X_ADS_HOSTS, xAdsHostsOnly } from './x-ads.ts';

export const X_WRITE_PROVIDER = 'xwrite_ads' as const;
export const X_WRITE_SCOPES = ['ads.read', 'ads.write', 'offline.access'] as const;
export const X_WRITE_HOSTS = X_ADS_HOSTS;
export const X_WRITE_API_VERSION = X_ADS_API_VERSION;

const CLIENT_ID = /^[A-Za-z0-9_-]{16,64}$/;
const X_ENTITY_ID = /^[A-Za-z0-9]{1,31}$/;
const SAFE_CODE = /^[A-Za-z0-9_.-]{1,64}$/;
const BUDGET_AMOUNT = /^(?!0+(?:\.0+)?$)\d{1,13}(?:\.\d{1,2})?$/;
const ISO_CURRENCY = /^[A-Z]{3}$/;
const ZERO_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set(['VND', 'JPY', 'KRW', 'BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'KMF', 'PYG', 'RWF', 'UGX', 'VUV', 'XAF', 'XOF', 'XPF']);
const MAX_ACCOUNTS = 200;
const MAX_PAGES = 20;
const DEFAULT_TOKEN_TTL_SECONDS = 7200;
const RATE_LIMITED_DELAY_MS = 15 * 60_000;

// Isolated Decimal configuration so global Decimal.set() mutations cannot affect money conversions.
const D = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });
const MAX_INT64_MICROS = new D('9223372036854775807');

export interface XWriteAppConfig {
  clientId: string;
  clientSecret: string;
}

export type XWriteClientConfig =
  | (XWriteAppConfig & { hubBacked?: false })
  | { hubBacked: true; clientId?: string; clientSecret?: string };

export interface XWriteSecret {
  accessToken: string;
  refreshToken: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const safeCode = (value: unknown): string | undefined => (typeof value === 'string' && SAFE_CODE.test(value) ? value : undefined);

// Preserves exact integer digits for large micro-currency and snowflake ID JSON numbers (> Number.MAX_SAFE_INTEGER)
// by quoting 16+ digit integer tokens on micro-currency and ID fields before JSON.parse.
export function parseXWriteJson(rawText: string): unknown {
  const safeText = rawText.replace(
    /("(?:daily_budget_amount_local_micro|total_budget_amount_local_micro|bid_amount_local_micro|tweet_id|id|user_id)"\s*:\s*)(-?\d{16,})(?=\s*[,}\]])/g,
    '$1"$2"',
  );
  return JSON.parse(safeText) as unknown;
}

export function parseXWriteSecret(secret: string, allowAccessTokenOnly = false): XWriteSecret {
  let parsed: unknown;
  try {
    parsed = JSON.parse(secret);
  } catch {
    throw new AdPlatformError('token_expired', 'BAD_SECRET');
  }
  const obj = isRecord(parsed) ? parsed : null;
  const refreshToken = typeof obj?.refreshToken === 'string' ? obj.refreshToken : '';
  const accessToken = typeof obj?.accessToken === 'string' ? obj.accessToken : '';
  if (refreshToken) return { accessToken, refreshToken };
  if (allowAccessTokenOnly && accessToken) return { accessToken, refreshToken: '' };
  throw new AdPlatformError('token_expired', 'BAD_SECRET');
}

// Safely reads a string or non-negative safe integer id matching X_ACCOUNT_ID / X_ENTITY_ID.
export function xWriteAccountId(value: unknown): string | null {
  const text = typeof value === 'string' ? value : typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : '';
  return X_ACCOUNT_ID.test(text) ? text : null;
}

export function xWriteEntityId(value: unknown): string | null {
  const text = typeof value === 'string' ? value : typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : '';
  return X_ENTITY_ID.test(text) ? text : null;
}

// Domain-separated keyed HMAC-SHA256 of the OAuth grant's initial refresh token, shared across all X Ads accounts
// connected in one exchange() so ADR-0043 pause-before-revoke and shared-grant lookup group sibling accounts cleanly
// without storing any token or X user id.
export function xWriteGrantHash(clientSecret: string, refreshToken: string): string {
  return createHmac('sha256', clientSecret).update(`ludy.ads.xwrite_ads.grant:${refreshToken}`).digest('hex');
}

// Encodes an X Ads account id and entity id into one external_id matching /^[A-Za-z0-9_-]{1,64}$/.
// X_ACCOUNT_ID contains only [A-Za-z0-9] (no underscore), so splitting on the single underscore is unambiguous.
export function xWriteCompositeId(accountId: string, entityId: string): string {
  if (!X_ACCOUNT_ID.test(accountId) || !X_ENTITY_ID.test(entityId)) throw new AdPlatformError('unknown', 'NO_ID');
  const composite = `${accountId}_${entityId}`;
  if (composite.length > 64) throw new AdPlatformError('unknown', 'NO_ID');
  return composite;
}

export function parseXWriteCompositeId(compositeId: string): { accountId: string; entityId: string } {
  const sep = compositeId.indexOf('_');
  if (sep <= 0 || compositeId.indexOf('_', sep + 1) !== -1) throw new AdPlatformError('bad_request', 'BAD_OBJECT');
  const accountId = compositeId.slice(0, sep);
  const entityId = compositeId.slice(sep + 1);
  if (!X_ACCOUNT_ID.test(accountId) || !X_ENTITY_ID.test(entityId)) throw new AdPlatformError('bad_request', 'BAD_OBJECT');
  return { accountId, entityId };
}

export function parseXWriteCompositeIdForAccount(compositeId: string, expectedAccountId: string): { accountId: string; entityId: string } {
  if (!X_ACCOUNT_ID.test(expectedAccountId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
  const parsed = parseXWriteCompositeId(compositeId);
  if (parsed.accountId !== expectedAccountId) throw new AdPlatformError('bad_request', 'BAD_OBJECT');
  return parsed;
}

// Converts a decimal budget string in the account currency's own units to X Ads integer micros (unit * 1_000_000) using Decimal.
// Never uses JS floating-point arithmetic, never rounds silently, and rejects fractional amounts for zero-decimal currencies.
export function xWriteMicros(amount: string, currency: string): string {
  if (!ISO_CURRENCY.test(currency)) throw new AdPlatformError('bad_request', 'CURRENCY_UNSUPPORTED');
  if (!BUDGET_AMOUNT.test(amount)) throw new AdPlatformError('bad_request', 'BUDGET_INVALID');
  const decimal = new D(amount);
  if (!decimal.isFinite() || decimal.lte(0)) throw new AdPlatformError('bad_request', 'BUDGET_INVALID');
  if (ZERO_DECIMAL_CURRENCIES.has(currency) && !decimal.isInteger()) throw new AdPlatformError('bad_request', 'BUDGET_FRACTION');
  const micros = decimal.mul(1_000_000);
  if (!micros.isInteger() || micros.lte(0) || micros.gt(MAX_INT64_MICROS)) throw new AdPlatformError('bad_request', 'BUDGET_INVALID');
  return micros.toFixed(0);
}

// Converts X Ads micro-currency integer (or digit string) back to an exact decimal string via Decimal.
export function xWriteFromMicros(value: unknown): string | null {
  const text = typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : typeof value === 'string' ? value : '';
  if (!/^\d{1,20}$/.test(text)) return null;
  return new D(text)
    .div(1_000_000)
    .toFixed()
    .replace(/(\.\d*?[1-9])0+$/, '$1')
    .replace(/\.0+$/, '');
}

// Converts an ISO 8601 timestamp with timezone offset (e.g. 2026-11-05T00:00:00+0700 or +07:00 or Z) to UTC YYYY-MM-DDTHH:MM:SSZ.
export function xWriteUtcIso(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:?\d{2})$/.test(value)) {
    throw new AdPlatformError('bad_request', 'TIME_INVALID');
  }
  const normalized = value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const ms = Date.parse(normalized);
  if (Number.isNaN(ms)) throw new AdPlatformError('bad_request', 'TIME_INVALID');
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function xWriteBasicAuth(app: XWriteAppConfig): string {
  return `Basic ${Buffer.from(`${encodeURIComponent(app.clientId)}:${encodeURIComponent(app.clientSecret)}`).toString('base64')}`;
}

export function validateXWriteApp(app: XWriteClientConfig, version: string = X_WRITE_API_VERSION): void {
  const hubBacked = 'hubBacked' in app && app.hubBacked === true;
  if (!hubBacked) {
    if (!CLIENT_ID.test(app.clientId ?? '')) throw new Error('invalid X Ads write client id');
    if (!app.clientSecret) throw new Error('missing X Ads write client secret');
  }
  if (!/^\d{1,3}$/.test(version)) throw new Error('invalid X Ads API version');
}

// Safe HTTP error keeping only status, safe code, and rate-limit reset timestamp, never raw response text or tokens.
export class XWriteHttpError extends Error {
  readonly status: number;
  readonly oauth: string | undefined;
  readonly code: string | undefined;
  readonly resetAt: Date | undefined;

  constructor(status: number, body: Record<string, unknown> | null, resetAt?: Date) {
    super(`X Ads write answered ${status}`);
    this.name = 'XWriteHttpError';
    this.status = status;
    this.resetAt = resetAt;
    this.oauth = safeCode(body?.error);
    const problemType = typeof body?.type === 'string' && body.type !== 'about:blank' ? safeCode(body.type.split('/').pop()) : undefined;
    const errors = Array.isArray(body?.errors) ? (body.errors as Array<{ code?: unknown }>) : [];
    const firstCode = errors
      .map((e) => (typeof e?.code === 'number' ? safeCode(String(e.code)) : safeCode(e?.code)))
      .find((c): c is string => c !== undefined);
    this.code = problemType ?? firstCode;
  }
}

export function xWriteRateLimitReset(response: Response): Date | undefined {
  const header = response.headers.get('x-rate-limit-reset');
  if (!header) return undefined;
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : undefined;
}

// Safe code-only mapping to AdPlatformError; never leaks raw provider error text or tokens.
export function xWriteError(error: unknown, now: () => Date = () => new Date()): AdPlatformError {
  if (error instanceof AdPlatformError) return error;
  if (error instanceof XWriteHttpError) {
    const code = safeCode(error.oauth ?? error.code) ?? String(error.status);
    if (error.oauth === 'invalid_client' || error.oauth === 'unauthorized_client') return new AdPlatformError('permission', code);
    if (error.oauth === 'invalid_grant' || error.status === 401) return new AdPlatformError('token_expired', code);
    if (error.status === 429 || error.code === 'RATE_LIMIT_EXCEEDED' || error.code === 'usage-capped') {
      const nowMs = now().getTime();
      const retryAt = error.resetAt && error.resetAt.getTime() > nowMs ? error.resetAt : new Date(nowMs + RATE_LIMITED_DELAY_MS);
      return new AdPlatformError('rate_limited', code, retryAt);
    }
    if (error.status === 403) return new AdPlatformError('permission', code);
    if (error.status >= 500) return new AdPlatformError('transient', code);
    if (error.status === 400 || error.status === 404) return new AdPlatformError('bad_request', code);
    return new AdPlatformError('unknown', code);
  }
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError' || (error instanceof TypeError && /fetch failed/i.test(error.message)))) {
    return new AdPlatformError('transient', 'NETWORK');
  }
  return new AdPlatformError('unknown');
}

interface TokenAnswer {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  scope?: unknown;
}

const expiryOf = (answer: TokenAnswer, now: Date): Date => {
  const seconds = Number(answer.expires_in);
  return new Date(now.getTime() + (Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_TOKEN_TTL_SECONDS) * 1000);
};

async function exchangeToken(fetchImpl: Fetch, app: XWriteAppConfig, form: Record<string, string>, signal?: AbortSignal): Promise<TokenAnswer> {
  const response = await fetchImpl('https://api.x.com/2/oauth2/token', {
    method: 'POST',
    headers: {
      authorization: xWriteBasicAuth(app),
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body: new URLSearchParams(form).toString(),
    ...(signal ? { signal } : {}),
  });
  const json = (await response.json().catch(() => null)) as unknown;
  if (!response.ok) throw new XWriteHttpError(response.status, isRecord(json) ? json : null, xWriteRateLimitReset(response));
  if (!isRecord(json)) throw new AdPlatformError('transient', 'BAD_STREAM');
  return json as TokenAnswer;
}

// Resolves a live access token from the sealed secret, falling back to a refresh only when accessToken is empty.
export async function xWriteAccessToken(secret: string, app: XWriteClientConfig, fetchImpl: Fetch, signal?: AbortSignal): Promise<string> {
  const hubBacked = 'hubBacked' in app && app.hubBacked === true;
  const parsed = parseXWriteSecret(secret, hubBacked);
  if (parsed.accessToken) return parsed.accessToken;
  if (!app.clientId || !app.clientSecret || !parsed.refreshToken) throw new AdPlatformError('token_expired', 'BAD_SECRET');
  const answer = await exchangeToken(fetchImpl, { clientId: app.clientId, clientSecret: app.clientSecret }, { grant_type: 'refresh_token', refresh_token: parsed.refreshToken }, signal);
  if (typeof answer.access_token !== 'string' || !answer.access_token) throw new AdPlatformError('transient', 'NO_ACCESS_TOKEN');
  return answer.access_token;
}

function parseAccount(raw: unknown): AdPlatformAccount | null {
  if (!isRecord(raw) || raw.deleted === true) return null;
  const id = xWriteAccountId(raw.id);
  const currency = typeof raw.currency === 'string' && ISO_CURRENCY.test(raw.currency) ? raw.currency : null;
  const tz = typeof raw.timezone === 'string' ? raw.timezone : typeof raw.time_zone === 'string' ? raw.time_zone : '';
  if (!id || !currency || !tz) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    return null;
  }
  const displayName = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 200) : `X Ads account ${id}`;
  return { externalAccountId: id, displayName, currency, timeZone: tz };
}

async function listAccounts(fetchImpl: Fetch, version: string, accessToken: string): Promise<AdPlatformAccount[]> {
  const out: AdPlatformAccount[] = [];
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES && out.length < MAX_ACCOUNTS; page++) {
    const params = new URLSearchParams({ with_deleted: 'false', count: String(MAX_ACCOUNTS) });
    if (cursor) params.set('cursor', cursor);
    const response = await fetchImpl(`https://ads-api.x.com/${version}/accounts?${params.toString()}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
    });
    const rawText = await response.text().catch(() => '');
    let json: unknown = null;
    if (rawText) {
      try {
        json = parseXWriteJson(rawText);
      } catch {
        json = null;
      }
    }
    if (!response.ok) throw new XWriteHttpError(response.status, isRecord(json) ? json : null, xWriteRateLimitReset(response));
    if (!isRecord(json) || !Array.isArray(json.data)) throw new AdPlatformError('transient', 'BAD_STREAM');
    for (const item of json.data) {
      const parsed = parseAccount(item);
      if (!parsed || seenIds.has(parsed.externalAccountId)) continue;
      seenIds.add(parsed.externalAccountId);
      out.push(parsed);
      if (out.length >= MAX_ACCOUNTS) break;
    }
    const next = typeof json.next_cursor === 'string' && json.next_cursor ? json.next_cursor : undefined;
    if (!next || seenCursors.has(next)) break;
    seenCursors.add(next);
    cursor = next;
  }
  return out;
}

function connectorError(error: unknown, codeStep = false): ConnectorError {
  if (error instanceof ConnectorError) return error;
  if (error instanceof AdPlatformError) {
    if (error.kind === 'permission') return new ConnectorError('denied', 'X Ads refused the request', error.code);
    return new ConnectorError('provider', 'X Ads could not be read', error.code ?? error.kind);
  }
  if (error instanceof XWriteHttpError) {
    if (codeStep && error.status >= 400 && error.status < 500 && error.oauth !== 'invalid_client') {
      return new ConnectorError('invalid_grant', 'X Ads refused the authorization code', error.oauth ?? String(error.status));
    }
    const code = safeCode(error.oauth ?? error.code) ?? String(error.status);
    return new ConnectorError(error.status === 403 || error.status === 429 ? 'denied' : 'provider', 'X Ads refused the request', code);
  }
  return new ConnectorError('provider', 'X Ads could not be reached');
}

// Renews the two-hour X Ads write OAuth 2.0 access token 30 minutes ahead of expiry and persists the rotated refresh token.
// Paired with channel-refresh.ts sweep-local `rotatedByGrant` deduplication for multi-account grants.
export class XWriteRefresher implements Refresher {
  readonly provider = X_WRITE_PROVIDER;
  readonly horizonSeconds = 30 * 60;
  private readonly app: XWriteAppConfig;
  private readonly fetch: Fetch;
  private readonly now: () => Date;

  constructor(app: XWriteAppConfig, options: { fetch?: Fetch; now?: () => Date } = {}) {
    validateXWriteApp(app);
    this.app = app;
    this.fetch = xAdsHostsOnly(options.fetch);
    this.now = options.now ?? (() => new Date());
  }

  async refresh(secret: string): Promise<{ secret: string; expiresAt: Date | null } | { refused: string } | { failed: string }> {
    let parsed: XWriteSecret;
    try {
      parsed = parseXWriteSecret(secret);
    } catch {
      return { refused: 'NO_REFRESH_TOKEN' };
    }
    try {
      const answer = await exchangeToken(this.fetch, this.app, { grant_type: 'refresh_token', refresh_token: parsed.refreshToken });
      if (typeof answer.access_token !== 'string' || !answer.access_token) return { failed: 'NO_ACCESS_TOKEN' };
      const next: XWriteSecret = {
        accessToken: answer.access_token,
        refreshToken: typeof answer.refresh_token === 'string' && answer.refresh_token ? answer.refresh_token : parsed.refreshToken,
      };
      return { secret: JSON.stringify(next), expiresAt: expiryOf(answer, this.now()) };
    } catch (error) {
      if (error instanceof XWriteHttpError && (error.oauth === 'invalid_client' || error.oauth === 'unauthorized_client')) {
        return { failed: error.oauth };
      }
      if (error instanceof XWriteHttpError && (error.status === 400 || error.status === 401)) {
        return { refused: error.oauth ?? 'invalid_grant' };
      }
      return { failed: error instanceof XWriteHttpError ? (error.oauth ?? error.code ?? String(error.status)) : 'NETWORK' };
    }
  }
}

export class XWriteConnector implements OAuthConnector {
  readonly provider = X_WRITE_PROVIDER;
  readonly pkce = true;
  private readonly app: XWriteAppConfig;
  private readonly fetch: Fetch;
  private readonly version: string;
  private readonly now: () => Date;

  constructor(app: XWriteAppConfig, options: { fetch?: Fetch; version?: string; now?: () => Date } = {}) {
    const version = options.version ?? X_WRITE_API_VERSION;
    validateXWriteApp(app, version);
    this.app = app;
    this.fetch = xAdsHostsOnly(options.fetch);
    this.version = version;
    this.now = options.now ?? (() => new Date());
  }

  authorizeUrl(input: AuthorizeInput): string {
    const url = new URL('https://x.com/i/oauth2/authorize');
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', this.app.clientId);
    url.searchParams.set('redirect_uri', input.redirectUri);
    url.searchParams.set('scope', X_WRITE_SCOPES.join(' '));
    url.searchParams.set('state', input.state);
    if (input.codeChallenge) {
      url.searchParams.set('code_challenge', input.codeChallenge);
      url.searchParams.set('code_challenge_method', 'S256');
    }
    return url.toString();
  }

  async exchange(input: ExchangeInput): Promise<ConnectedAccount[]> {
    if (!input.codeVerifier) throw new ConnectorError('invalid_grant', 'X Ads write needs the PKCE verifier of the attempt');
    const answer = await exchangeToken(this.fetch, this.app, {
      grant_type: 'authorization_code',
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.codeVerifier,
    }).catch((error: unknown) => {
      throw connectorError(error, true);
    });
    if (typeof answer.access_token !== 'string' || !answer.access_token) throw new ConnectorError('provider', 'X Ads answered without an access token');
    if (typeof answer.refresh_token !== 'string' || !answer.refresh_token) throw new ConnectorError('provider', 'X Ads answered without a refresh token');
    const granted = typeof answer.scope === 'string' ? answer.scope.split(' ').filter(Boolean) : [];
    if (!X_WRITE_SCOPES.every((s) => granted.includes(s))) {
      throw new ConnectorError('denied', 'X did not grant the X Ads write permissions', 'MISSING_PERMISSION');
    }
    const accounts = await listAccounts(this.fetch, this.version, answer.access_token).catch((error: unknown) => {
      throw connectorError(xWriteError(error, this.now));
    });
    const secret = JSON.stringify({ accessToken: answer.access_token, refreshToken: answer.refresh_token } satisfies XWriteSecret);
    const grantedByHash = xWriteGrantHash(this.app.clientSecret, answer.refresh_token);
    const expiresAt = expiryOf(answer, this.now());
    return accounts.map((a) => ({
      provider: X_WRITE_PROVIDER,
      externalAccountId: a.externalAccountId,
      displayName: a.displayName,
      scopes: [...granted],
      expiresAt,
      secret,
      grantedByHash,
    }));
  }
}
