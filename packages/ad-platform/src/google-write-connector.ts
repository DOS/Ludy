// SPDX-License-Identifier: AGPL-3.0-only
// Google Ads write connection and read-only transport helpers (ADR-0043, #8074, #8082):
// separate OAuth 2.0 client (CHANNEL_GOOGLE_ADS_WRITE_CLIENT_ID / _SECRET / _DEVELOPER_TOKEN) paired
// with `google_ads` under provider id `googlewrite_ads`. Keeps `google.ts` 100% read-only.
// Every call in this file is read-only (OAuth token exchange/refresh, `customers:listAccessibleCustomers`,
// and GAQL `googleAds:searchStream`), pinned to `oauth2.googleapis.com` and `googleads.googleapis.com`
// over HTTPS with no redirects.
import { createHmac } from 'node:crypto';
import { Decimal } from 'decimal.js';
import type { AuthorizeInput, ConnectedAccount, ExchangeInput, Fetch, OAuthConnector } from '@ludy/channel';
import { ConnectorError } from '@ludy/channel';
import { AdPlatformError } from './index.ts';
import { GOOGLE_ADS_HOSTS, GOOGLE_ADS_SCOPES, GOOGLE_CUSTOMER_ID, googleAdsError, googleHostsOnly } from './google.ts';

export const GOOGLE_WRITE_PROVIDER = 'googlewrite_ads' as const;
export const GOOGLE_WRITE_SCOPES = GOOGLE_ADS_SCOPES;
export const GOOGLE_WRITE_API_VERSION = 'v26.1' as const;

const CLIENT_ID = /^[0-9]{6,32}-[A-Za-z0-9_-]{8,64}\.apps\.googleusercontent\.com$/;
const DEVELOPER_TOKEN = /^[\x21-\x7e]{6,128}$/;
const API_VERSION = /^v\d{1,3}(\.\d{1,2})?$/;
const SAFE_CODE = /^[A-Za-z0-9_.]{1,64}$/;
const MAX_ACCOUNTS = 200;
const RATE_LIMITED_DELAY_MS = 60 * 60_000;
const TEMPORARILY_EXHAUSTED_DELAY_MS = 5 * 60_000;

const MoneyDecimal = Decimal.clone({ precision: 40 });
const MAX_INT64_MICROS = new MoneyDecimal('9223372036854775807');

// Currencies supported for Google Ads daily budget micro-unit conversions.
// Every currency in Google Ads uses 1_000_000 micros per major unit; decimals specify the currency's billable precision.
const GOOGLE_CURRENCY_DECIMALS: Readonly<Record<string, 0 | 2>> = {
  VND: 0,
  JPY: 0,
  KRW: 0,
  USD: 2,
  EUR: 2,
  GBP: 2,
  AUD: 2,
  CAD: 2,
  SGD: 2,
  THB: 2,
};

export const GOOGLE_BUDGET_CURRENCIES: readonly string[] = Object.freeze(Object.keys(GOOGLE_CURRENCY_DECIMALS));

// Converts a decimal budget string in the account currency's major units to Google Ads integer `amount_micros`
// using exact Decimal arithmetic (precision 40, never JS number math).
export function googleAmountToMicros(amount: string, currency: string): string {
  const places = Object.hasOwn(GOOGLE_CURRENCY_DECIMALS, currency) ? GOOGLE_CURRENCY_DECIMALS[currency] : undefined;
  if (places === undefined) throw new AdPlatformError('bad_request', 'CURRENCY_UNSUPPORTED');
  if (!/^(\d{1,13})(?:\.(\d{1,6}))?$/.test(amount)) throw new AdPlatformError('bad_request', 'BUDGET_INVALID');
  const value = new MoneyDecimal(amount);
  if (!value.isFinite() || value.lte(0)) throw new AdPlatformError('bad_request', 'BUDGET_INVALID');
  const scaled = value.mul(new MoneyDecimal(10).pow(places));
  if (!scaled.isInteger()) throw new AdPlatformError('bad_request', 'BUDGET_FRACTION');
  const micros = value.mul(1_000_000);
  if (!micros.isInteger() || micros.lte(0) || micros.gt(MAX_INT64_MICROS)) throw new AdPlatformError('bad_request', 'BUDGET_INVALID');
  return micros.toFixed(0);
}

// Inverse conversion: Google Ads integer `amount_micros` back to a plain decimal string in the account currency's major units.
export function googleMicrosToAmount(micros: string | number, currency: string): string {
  const places = Object.hasOwn(GOOGLE_CURRENCY_DECIMALS, currency) ? GOOGLE_CURRENCY_DECIMALS[currency] : undefined;
  if (places === undefined) throw new AdPlatformError('bad_request', 'CURRENCY_UNSUPPORTED');
  const text = typeof micros === 'number' && Number.isSafeInteger(micros) && micros >= 0 ? String(micros) : typeof micros === 'string' ? micros : '';
  if (!/^\d{1,22}$/.test(text)) throw new AdPlatformError('unknown', 'BUDGET_UNREADABLE');
  const value = new MoneyDecimal(text).div(1_000_000);
  if (!value.isFinite() || value.lt(0)) throw new AdPlatformError('unknown', 'BUDGET_UNREADABLE');
  return value.toFixed();
}

export interface GoogleWriteAppConfig {
  clientId: string;
  clientSecret: string;
  developerToken: string;
}

export type GoogleWriteClientConfig =
  | GoogleWriteAppConfig
  | { hubBacked: true; clientId?: string; clientSecret?: string; developerToken?: string };

export interface GoogleWriteSecret {
  refreshToken?: string;
  accessToken?: string;
  customerId: string;
  developerToken?: string;
}

export function parseGoogleWriteSecret(secret: string, allowAccessToken = false): GoogleWriteSecret {
  let parsed: unknown;
  try {
    parsed = JSON.parse(secret);
  } catch {
    throw new AdPlatformError('unknown', 'BAD_SECRET');
  }
  const raw = parsed as { refreshToken?: unknown; accessToken?: unknown; customerId?: unknown; developerToken?: unknown } | null;
  const refreshToken = typeof raw?.refreshToken === 'string' && raw.refreshToken !== '' ? raw.refreshToken : undefined;
  const customerId = raw?.customerId;
  if (typeof customerId !== 'string' || !GOOGLE_CUSTOMER_ID.test(customerId)) throw new AdPlatformError('unknown', 'BAD_SECRET');
  if (!allowAccessToken) {
    if (!refreshToken) throw new AdPlatformError('unknown', 'BAD_SECRET');
    return { refreshToken, customerId };
  }
  const accessToken = typeof raw?.accessToken === 'string' && raw.accessToken !== '' ? raw.accessToken : undefined;
  const developerToken = typeof raw?.developerToken === 'string' && raw.developerToken !== '' ? raw.developerToken : undefined;
  if (developerToken !== undefined && !DEVELOPER_TOKEN.test(developerToken)) throw new AdPlatformError('unknown', 'BAD_SECRET');
  if (refreshToken) {
    return {
      refreshToken,
      ...(accessToken ? { accessToken } : {}),
      customerId,
      ...(developerToken ? { developerToken } : {}),
    };
  }
  if (accessToken) {
    return {
      accessToken,
      customerId,
      ...(developerToken ? { developerToken } : {}),
    };
  }
  throw new AdPlatformError('unknown', 'BAD_SECRET');
}

// Parses only the refresh token (used by revokeToken where customerId may not be needed).
export function parseGoogleRefreshToken(secret: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(secret);
  } catch {
    throw new AdPlatformError('unknown', 'BAD_SECRET');
  }
  const refreshToken = (parsed as { refreshToken?: unknown } | null)?.refreshToken;
  if (typeof refreshToken !== 'string' || refreshToken === '') throw new AdPlatformError('unknown', 'BAD_SECRET');
  return refreshToken;
}

const safeCode = (value: unknown): string | undefined => (typeof value === 'string' && SAFE_CODE.test(value) ? value : undefined);
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const objectOf = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});
const parseDelayMs = (value: unknown): number | undefined => {
  const match = typeof value === 'string' ? /^(\d{1,9})(?:\.\d+)?s$/.exec(value) : null;
  return match ? Number(match[1]) * 1000 : undefined;
};

export class GoogleWriteHttpError extends Error {
  readonly status: number;
  readonly oauth: string | undefined;
  readonly code: string | undefined;
  readonly statusWord: string | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(status: number, body: Record<string, unknown> | null) {
    super(`Google answered ${status}`);
    this.name = 'GoogleWriteHttpError';
    this.status = status;
    this.oauth = safeCode(body?.error);
    const error = isRecord(body?.error) ? (body.error as { status?: unknown; details?: unknown }) : null;
    this.statusWord = safeCode(error?.status);
    let code: string | undefined;
    let retry: number | undefined;
    for (const detail of Array.isArray(error?.details) ? error.details : []) {
      if (!isRecord(detail)) continue;
      for (const e of Array.isArray(detail.errors) ? detail.errors : []) {
        if (!isRecord(e)) continue;
        const entries = isRecord(e.errorCode) ? Object.values(e.errorCode) : [];
        const first = entries.find((v) => safeCode(v) !== undefined);
        if (code === undefined && typeof first === 'string') code = first;
        const quota = isRecord(e.details) ? (e.details as { quotaErrorDetails?: { retryDelay?: unknown } }).quotaErrorDetails : undefined;
        const wait = parseDelayMs(quota?.retryDelay);
        if (retry === undefined && wait !== undefined) retry = wait;
      }
      const wait = parseDelayMs(detail.retryDelay);
      if (retry === undefined && wait !== undefined) retry = wait;
    }
    this.code = code;
    this.retryAfterMs = retry;
  }
}

export function googleWriteError(error: unknown, now: () => Date = () => new Date()): AdPlatformError {
  if (error instanceof AdPlatformError) return error;
  if (error instanceof GoogleWriteHttpError) {
    const code = safeCode(error.oauth ?? error.code ?? error.statusWord) ?? String(error.status);
    if (error.oauth === 'invalid_grant') return new AdPlatformError('token_expired', code);
    if (error.oauth === 'invalid_client' || error.oauth === 'unauthorized_client') return new AdPlatformError('permission', code);
    if (error.status === 401 || error.statusWord === 'UNAUTHENTICATED') return new AdPlatformError('token_expired', code);
    if (error.status === 429 || error.statusWord === 'RESOURCE_EXHAUSTED' || error.code === 'RESOURCE_TEMPORARILY_EXHAUSTED') {
      const wait = error.retryAfterMs ?? (error.code === 'RESOURCE_TEMPORARILY_EXHAUSTED' ? TEMPORARILY_EXHAUSTED_DELAY_MS : RATE_LIMITED_DELAY_MS);
      return new AdPlatformError('rate_limited', code, new Date(now().getTime() + wait));
    }
    if (error.status === 403 || error.statusWord === 'PERMISSION_DENIED') return new AdPlatformError('permission', code);
    if (error.status >= 500) return new AdPlatformError('transient', code);
    if (error.status === 400 || error.status === 404) return new AdPlatformError('bad_request', code);
    return new AdPlatformError('unknown', code);
  }
  return googleAdsError(error, now);
}

interface TokenAnswer {
  access_token?: unknown;
  refresh_token?: unknown;
  refresh_token_expires_in?: unknown;
  scope?: unknown;
}

export function validateGoogleWriteConfig(app: GoogleWriteAppConfig, version: string = GOOGLE_WRITE_API_VERSION): void {
  if (!CLIENT_ID.test(app.clientId)) throw new Error('invalid Google client id');
  if (!app.clientSecret) throw new Error('missing Google client secret');
  if (!DEVELOPER_TOKEN.test(app.developerToken)) throw new Error('invalid Google Ads developer token');
  if (!API_VERSION.test(version)) throw new Error('invalid Google Ads API version');
}

// Read-only Google Ads API v26.1 client shared by the connector and state reader (OAuth token + listAccessible + GAQL searchStream).
export class GoogleWriteReadClient {
  readonly hosts = GOOGLE_ADS_HOSTS;
  readonly version: string;
  protected readonly fetch: Fetch;
  protected readonly app: { clientId: string; clientSecret: string; developerToken: string };

  constructor(app: GoogleWriteClientConfig, fetchImpl?: Fetch, version: string = GOOGLE_WRITE_API_VERSION) {
    const hubBacked = 'hubBacked' in app && app.hubBacked === true;
    if (!hubBacked) {
      validateGoogleWriteConfig(app as GoogleWriteAppConfig, version);
    } else {
      if (!API_VERSION.test(version)) throw new Error('invalid Google Ads API version');
      if (app.developerToken !== undefined && app.developerToken !== '' && !DEVELOPER_TOKEN.test(app.developerToken)) {
        throw new Error('invalid Google Ads developer token');
      }
    }
    this.app = {
      clientId: app.clientId ?? '',
      clientSecret: app.clientSecret ?? '',
      developerToken: app.developerToken ?? '',
    };
    this.fetch = googleHostsOnly(fetchImpl);
    this.version = version;
  }

  get clientId(): string {
    return this.app.clientId;
  }

  protected authHeaders(accessToken: string, jsonBody = false, developerTokenOverride?: string): Record<string, string> {
    const devToken = developerTokenOverride ?? this.app.developerToken;
    return {
      authorization: `Bearer ${accessToken}`,
      ...(devToken !== '' ? { 'developer-token': devToken } : {}),
      accept: 'application/json',
      ...(jsonBody ? { 'content-type': 'application/json' } : {}),
    };
  }

  async token(form: Record<string, string>, signal?: AbortSignal): Promise<TokenAnswer> {
    if (!this.app.clientId || !this.app.clientSecret) throw new AdPlatformError('token_expired', 'BAD_SECRET');
    const response = await this.fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ client_id: this.app.clientId, client_secret: this.app.clientSecret, ...form }).toString(),
      ...(signal ? { signal } : {}),
    });
    const json = (await response.json().catch(() => null)) as unknown;
    if (!response.ok) throw new GoogleWriteHttpError(response.status, isRecord(json) ? json : null);
    if (!isRecord(json)) throw new AdPlatformError('transient', 'BAD_STREAM');
    return json as TokenAnswer;
  }

  async accessToken(refreshToken: string, signal?: AbortSignal): Promise<string> {
    const answer = await this.token({ grant_type: 'refresh_token', refresh_token: refreshToken }, signal);
    if (typeof answer.access_token !== 'string' || !answer.access_token) throw new AdPlatformError('transient', 'NO_ACCESS_TOKEN');
    return answer.access_token;
  }

  async resolveAccessToken(parsed: GoogleWriteSecret, signal?: AbortSignal): Promise<string> {
    if (parsed.accessToken) return parsed.accessToken;
    if (parsed.refreshToken) return this.accessToken(parsed.refreshToken, signal);
    throw new AdPlatformError('unknown', 'BAD_SECRET');
  }

  async listAccessible(accessToken: string, developerToken?: string): Promise<string[]> {
    const response = await this.fetch(`https://googleads.googleapis.com/${this.version}/customers:listAccessibleCustomers`, {
      method: 'GET',
      headers: this.authHeaders(accessToken, false, developerToken),
    });
    const json = (await response.json().catch(() => null)) as unknown;
    if (!response.ok) throw new GoogleWriteHttpError(response.status, isRecord(json) ? json : null);
    if (!isRecord(json)) throw new AdPlatformError('transient', 'BAD_STREAM');
    const ids: string[] = [];
    for (const name of Array.isArray(json.resourceNames) ? json.resourceNames : []) {
      const id = typeof name === 'string' ? /^customers\/(\d{10})$/.exec(name)?.[1] : undefined;
      if (id) ids.push(id);
    }
    return ids.slice(0, MAX_ACCOUNTS);
  }

  async search(accessToken: string, customerId: string, query: string, signal?: AbortSignal, developerToken?: string): Promise<Array<Record<string, unknown>>> {
    if (!GOOGLE_CUSTOMER_ID.test(customerId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    const response = await this.fetch(`https://googleads.googleapis.com/${this.version}/customers/${customerId}/googleAds:searchStream`, {
      method: 'POST',
      headers: this.authHeaders(accessToken, true, developerToken),
      body: JSON.stringify({ query }),
      ...(signal ? { signal } : {}),
    });
    const json = (await response.json().catch(() => null)) as unknown;
    if (!response.ok) throw new GoogleWriteHttpError(response.status, isRecord(json) ? json : Array.isArray(json) && isRecord(json[0]) ? json[0] : null);
    if (!Array.isArray(json) || !json.every(isRecord)) throw new AdPlatformError('transient', 'BAD_STREAM');
    const rows: Array<Record<string, unknown>> = [];
    for (const batch of json) {
      if (batch.error !== undefined && batch.error !== null) {
        const status = isRecord(batch.error) && typeof batch.error.code === 'number' ? batch.error.code : 500;
        throw new GoogleWriteHttpError(status, batch);
      }
      if (batch.results === undefined) continue;
      if (!Array.isArray(batch.results) || !batch.results.every(isRecord)) throw new AdPlatformError('transient', 'BAD_STREAM');
      for (const row of batch.results) rows.push(row);
    }
    return rows;
  }
}

const ACCOUNT_QUERY = 'SELECT customer.id, customer.descriptive_name, customer.currency_code, customer.time_zone, customer.manager, customer.status FROM customer';

// Verifies one Google Ads customer account is non-manager, enabled, and matches the expected currency when asked.
// Kept here so `google-write.ts` never spells any activation status word.
export async function verifyGoogleWriteCustomer(
  client: GoogleWriteReadClient,
  accessToken: string,
  customerId: string,
  expectedCurrency?: string,
  developerToken?: string,
): Promise<{ canRunAds: boolean; currency: string | null }> {
  const rows = await client.search(accessToken, customerId, ACCOUNT_QUERY, undefined, developerToken);
  const customer = objectOf(rows[0]?.customer);
  if (rows.length === 0 || customer.manager === true || customer.status !== 'ENABLED') {
    return { canRunAds: false, currency: typeof customer.currencyCode === 'string' ? customer.currencyCode : null };
  }
  const currency = typeof customer.currencyCode === 'string' ? customer.currencyCode.trim() : '';
  if (expectedCurrency !== undefined) {
    if (expectedCurrency.trim() === '' || currency === '') throw new AdPlatformError('bad_request', 'CURRENCY_UNKNOWN');
    if (currency !== expectedCurrency) throw new AdPlatformError('bad_request', 'CURRENCY_MISMATCH');
  }
  return { canRunAds: true, currency: currency || null };
}

const COUNTRY_CODE = /^[A-Z]{2}$/;
const NUMERIC_GEO_ID = /^\d{1,20}$/;

// Resolves ISO 3166-1 alpha-2 country codes to Google Ads `geo_target_constant` numeric IDs (read-only GAQL).
// Kept here so `google-write.ts` never spells any activation status word. Fails closed if any country cannot be resolved uniquely.
export async function resolveGoogleCountryGeoTargets(
  client: GoogleWriteReadClient,
  accessToken: string,
  customerId: string,
  countries: readonly string[],
  developerToken?: string,
): Promise<string[]> {
  const unique: string[] = [];
  for (const raw of countries) {
    const code = raw.trim().toUpperCase();
    if (!COUNTRY_CODE.test(code)) throw new AdPlatformError('bad_request', 'BAD_TARGETING');
    if (!unique.includes(code)) unique.push(code);
  }
  if (unique.length === 0) return [];
  const inList = unique.map((c) => `'${c}'`).join(', ');
  const rows = await client.search(
    accessToken,
    customerId,
    `SELECT geo_target_constant.id, geo_target_constant.country_code FROM geo_target_constant WHERE geo_target_constant.country_code IN (${inList}) AND geo_target_constant.target_type = 'Country' AND geo_target_constant.status = 'ENABLED'`,
    undefined,
    developerToken,
  );
  const byCountry = new Map<string, Set<string>>();
  for (const row of rows) {
    const geo = objectOf(row.geoTargetConstant);
    const code = typeof geo.countryCode === 'string' ? geo.countryCode.toUpperCase() : '';
    const id = typeof geo.id === 'number' && Number.isSafeInteger(geo.id) && geo.id >= 0 ? String(geo.id) : typeof geo.id === 'string' ? geo.id : '';
    if (!COUNTRY_CODE.test(code) || !NUMERIC_GEO_ID.test(id)) continue;
    const set = byCountry.get(code) ?? new Set<string>();
    set.add(id);
    byCountry.set(code, set);
  }
  const out: string[] = [];
  for (const code of unique) {
    const ids = byCountry.get(code);
    if (!ids || ids.size !== 1) throw new AdPlatformError('bad_request', 'BAD_TARGETING');
    out.push([...ids][0] as string);
  }
  return out;
}

interface AccessibleAccount {
  externalAccountId: string;
  displayName: string;
}

async function listWritableAccounts(client: GoogleWriteReadClient, accessToken: string): Promise<AccessibleAccount[]> {
  const out: AccessibleAccount[] = [];
  let sawManager = false;
  for (const id of await client.listAccessible(accessToken)) {
    let rows: Array<Record<string, unknown>>;
    try {
      rows = await client.search(accessToken, id, ACCOUNT_QUERY);
    } catch (error) {
      const mapped = googleWriteError(error);
      if (mapped.kind === 'token_expired' || mapped.kind === 'rate_limited') throw error;
      continue;
    }
    const customer = objectOf(rows[0]?.customer);
    if (customer.manager === true) {
      sawManager = true;
      continue;
    }
    if (customer.status !== 'ENABLED') continue;
    const currency = customer.currencyCode;
    const timeZone = customer.timeZone;
    if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency) || typeof timeZone !== 'string' || !timeZone) continue;
    const name = typeof customer.descriptiveName === 'string' && customer.descriptiveName.trim() ? customer.descriptiveName.trim().slice(0, 200) : `Google Ads account ${id}`;
    out.push({ externalAccountId: id, displayName: name });
  }
  if (out.length === 0 && sawManager) throw new AdPlatformError('permission', 'MANAGER_ACCOUNT_UNSUPPORTED');
  return out;
}

function connectorError(error: unknown, codeStep = false): ConnectorError {
  if (error instanceof ConnectorError) return error;
  if (error instanceof AdPlatformError) {
    if (error.kind === 'permission') return new ConnectorError('denied', 'Google refused the request', error.code);
    return new ConnectorError('provider', 'Google could not be read', error.code ?? error.kind);
  }
  if (error instanceof GoogleWriteHttpError) {
    if (codeStep && error.oauth === 'invalid_grant') return new ConnectorError('invalid_grant', 'Google refused the authorization code', 'invalid_grant');
    const code = safeCode(error.code ?? error.oauth ?? error.statusWord) ?? String(error.status);
    return new ConnectorError(error.status === 403 || error.status === 429 ? 'denied' : 'provider', 'Google refused the request', code);
  }
  return new ConnectorError('provider', 'Google could not be reached');
}

export class GoogleWriteConnector implements OAuthConnector {
  readonly provider = GOOGLE_WRITE_PROVIDER;
  readonly pkce = true;
  private readonly client: GoogleWriteReadClient;
  private readonly clientSecret: string;
  private readonly now: () => Date;

  constructor(app: GoogleWriteAppConfig, options: { fetch?: Fetch; version?: string; now?: () => Date } = {}) {
    this.client = new GoogleWriteReadClient(app, options.fetch, options.version);
    this.clientSecret = app.clientSecret;
    this.now = options.now ?? (() => new Date());
  }

  authorizeUrl(input: AuthorizeInput): string {
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.searchParams.set('client_id', this.client.clientId);
    url.searchParams.set('redirect_uri', input.redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', GOOGLE_WRITE_SCOPES.join(' '));
    url.searchParams.set('state', input.state);
    url.searchParams.set('access_type', 'offline');
    url.searchParams.set('prompt', 'consent');
    url.searchParams.set('include_granted_scopes', 'false');
    if (input.codeChallenge) {
      url.searchParams.set('code_challenge', input.codeChallenge);
      url.searchParams.set('code_challenge_method', 'S256');
    }
    return url.toString();
  }

  async exchange(input: ExchangeInput): Promise<ConnectedAccount[]> {
    const answer = await this.client
      .token({
        grant_type: 'authorization_code',
        code: input.code,
        redirect_uri: input.redirectUri,
        ...(input.codeVerifier ? { code_verifier: input.codeVerifier } : {}),
      })
      .catch((error: unknown) => {
        throw connectorError(error, true);
      });
    if (typeof answer.access_token !== 'string' || !answer.access_token) throw new ConnectorError('provider', 'Google answered without an access token');
    if (typeof answer.refresh_token !== 'string' || !answer.refresh_token) throw new ConnectorError('provider', 'Google answered without a refresh token');
    const refreshToken = answer.refresh_token;
    const granted = typeof answer.scope === 'string' ? answer.scope.split(' ').filter(Boolean) : [];
    if (!GOOGLE_WRITE_SCOPES.every((s) => granted.includes(s))) {
      throw new ConnectorError('denied', 'Google did not grant the Google Ads permission', 'MISSING_PERMISSION');
    }
    const accounts = await listWritableAccounts(this.client, answer.access_token).catch((error: unknown) => {
      throw connectorError(googleWriteError(error));
    });
    const grantedByHash = createHmac('sha256', this.clientSecret).update(`googlewrite_ads:grant:${refreshToken}`).digest('hex');
    const seconds = Number(answer.refresh_token_expires_in);
    const expiresAt = Number.isFinite(seconds) && seconds > 0 && seconds <= 366 * 86_400 ? new Date(this.now().getTime() + seconds * 1000) : null;
    return accounts.map((a) => ({
      provider: GOOGLE_WRITE_PROVIDER,
      externalAccountId: a.externalAccountId,
      displayName: a.displayName,
      scopes: [...granted],
      expiresAt,
      secret: JSON.stringify({ refreshToken, customerId: a.externalAccountId } satisfies GoogleWriteSecret),
      grantedByHash,
    }));
  }
}
