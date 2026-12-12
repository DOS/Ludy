// SPDX-License-Identifier: AGPL-3.0-only
// X Ads v12, read only (ADR-0040, issue #7925): OAuth 2.0 Authorization Code with PKCE on api.x.com and read-only
// account/campaign/stats calls on ads-api.x.com. Each deployment brings its own X developer app
// (CHANNEL_X_ADS_CLIENT_ID and CHANNEL_X_ADS_CLIENT_SECRET), kept separate from Social posting (CHANNEL_X_*).
//
// Reading only: every call to ads-api.x.com is a GET (accounts, single account, campaigns, synchronous daily stats),
// and the only POST is to api.x.com/2/oauth2/token for code exchange or access-token refresh. Both hosts are pinned
// below; any other host, plain http, credentials in the URL, or redirect is refused before leaving the process.
import { Decimal } from 'decimal.js';
import type { AuthorizeInput, ConnectedAccount, ExchangeInput, Fetch, OAuthConnector, Refresher } from '@ludy/channel';
import { ConnectorError, allowlistedFetch } from '@ludy/channel';
import { AdPlatformError, type AdDailyRow, type AdPlatform, type AdPlatformAccount, type AdPlatformCapabilities } from './index.ts';

export const X_ADS_PROVIDER = 'x_ads' as const;
export const X_ADS_API_VERSION = '12';
export const X_ADS_HOSTS = ['ads-api.x.com', 'api.x.com'] as const;
export const X_ADS_SCOPES = ['tweet.read', 'users.read', 'offline.access', 'ads.read'] as const;
export const X_ACCOUNT_ID = /^[A-Za-z0-9]{1,32}$/;

const X_CAMPAIGN_ID = /^[A-Za-z0-9_-]{1,64}$/;
const CLIENT_ID = /^[A-Za-z0-9_-]{16,64}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_CODE = /^[A-Za-z0-9_.-]{1,64}$/;
const MAX_ACCOUNTS = 200;
const MAX_CAMPAIGNS = 1000;
const MAX_PAGES = 20;
const MAX_READ_DAYS = 93;
const STATS_WINDOW_DAYS = 7;
const STATS_ENTITY_BATCH = 20;
const REQUEST_TIMEOUT_MS = 30_000;
const DAY_MS = 86_400_000;
const DEFAULT_TOKEN_TTL_SECONDS = 7200;

// Isolated Decimal configuration so global Decimal.set() mutations cannot affect money conversions.
const D = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });

// X Ads attribution and billing figures can revise for up to 14 days.
const X_ADS_REVISION_DAYS = 14;
const X_ADS_CAPABILITIES: AdPlatformCapabilities = {
  revisionDays: X_ADS_REVISION_DAYS,
  resultKinds: ['engagements', 'clicks', 'conversion_purchases', 'leads'],
};

// Default hold when X answers 429 without x-rate-limit-reset (X Ads uses 15-minute windows).
const RATE_LIMITED_DELAY_MS = 15 * 60_000;

export interface XAdsAppConfig {
  clientId: string;
  clientSecret: string;
}

export interface XAdsSecret {
  accessToken: string;
  refreshToken: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const safeCode = (value: unknown): string | undefined => (typeof value === 'string' && SAFE_CODE.test(value) ? value : undefined);

function parseSecret(secret: string, allowAccessTokenOnly = false): XAdsSecret {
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
  if (accessToken && (allowAccessTokenOnly || obj?.hubResolved === true)) return { accessToken, refreshToken: '' };
  throw new AdPlatformError('token_expired', 'BAD_SECRET');
}

// A failure from X's OAuth or Ads servers: keeps only the HTTP status, safe code, and reset timestamp.
// Never keeps raw response text, detail, or error_description (which may carry account names or tokens).
class XAdsHttpError extends Error {
  readonly status: number;
  readonly oauth: string | undefined;
  readonly code: string | undefined;
  readonly resetAt: Date | undefined;

  constructor(status: number, body: Record<string, unknown> | null, resetAt?: Date) {
    super(`X Ads answered ${status}`);
    this.name = 'XAdsHttpError';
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

// Safe code-only mapping to AdPlatformError; never exposes raw response text.
export function xAdsError(error: unknown, now: () => Date = () => new Date()): AdPlatformError {
  if (error instanceof AdPlatformError) return error;
  if (error instanceof XAdsHttpError) {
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

// Fetch bound strictly to https on ads-api.x.com and api.x.com, no embedded credentials, no redirects, 30 s timeout.
export function xAdsHostsOnly(fetchImpl?: Fetch): Fetch {
  const guarded = allowlistedFetch(X_ADS_HOSTS, fetchImpl, REQUEST_TIMEOUT_MS);
  return async (input, init) => {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      throw new AdPlatformError('unknown', 'HOST_NOT_ALLOWED');
    }
    if (url.protocol !== 'https:' || !(X_ADS_HOSTS as readonly string[]).includes(url.host) || url.username !== '' || url.password !== '') {
      throw new AdPlatformError('unknown', 'HOST_NOT_ALLOWED');
    }
    return guarded(input, init);
  };
}

interface TokenAnswer {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  scope?: unknown;
}

// Preserves exact integer digits for large micro-currency JSON numbers (> Number.MAX_SAFE_INTEGER, e.g. high-spend VND accounts)
// by quoting 16+ digit integer tokens inside `billed_charge_local_micro` arrays before JSON.parse.
function parseJsonPreservingMicros(rawText: string): unknown {
  const safeText = rawText.replace(/("billed_charge_local_micro"\s*:\s*\[)([^\]]*)(\])/g, (_full, open: string, body: string, close: string) => {
    const quoted = body.replace(/(?<![\d."'-])-?\d{16,}(?![\d."'])/g, '"$&"');
    return `${open}${quoted}${close}`;
  });
  return JSON.parse(safeText) as unknown;
}

type XAdsClientConfig = XAdsAppConfig | { hubBacked: true; clientId?: string; clientSecret?: string };

class XAdsClient {
  private readonly fetch: Fetch;
  private readonly app: { clientId: string; clientSecret: string };
  private readonly version: string;

  constructor(app: XAdsClientConfig, fetchImpl?: Fetch, version: string = X_ADS_API_VERSION) {
    const hubBacked = 'hubBacked' in app && app.hubBacked === true;
    const clientId = app.clientId ?? '';
    const clientSecret = app.clientSecret ?? '';
    if (!hubBacked) {
      if (!CLIENT_ID.test(clientId)) throw new Error('invalid X Ads client id');
      if (!clientSecret) throw new Error('missing X Ads client secret');
    }
    if (!/^\d{1,3}$/.test(version)) throw new Error('invalid X Ads API version');
    this.app = { clientId, clientSecret };
    this.fetch = xAdsHostsOnly(fetchImpl);
    this.version = version;
  }

  get clientId(): string {
    return this.app.clientId;
  }

  // OAuth 2.0 confidential client token exchange / refresh using HTTP Basic authentication.
  async token(form: Record<string, string>): Promise<TokenAnswer> {
    if (!this.app.clientId || !this.app.clientSecret) throw new AdPlatformError('token_expired', 'BAD_SECRET');
    const basic = Buffer.from(`${encodeURIComponent(this.app.clientId)}:${encodeURIComponent(this.app.clientSecret)}`).toString('base64');
    const response = await this.fetch('https://api.x.com/2/oauth2/token', {
      method: 'POST',
      headers: {
        authorization: `Basic ${basic}`,
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: new URLSearchParams(form).toString(),
    });
    const json = (await response.json().catch(() => null)) as unknown;
    if (!response.ok) throw new XAdsHttpError(response.status, isRecord(json) ? json : null, rateLimitResetOf(response));
    if (!isRecord(json)) throw new AdPlatformError('transient', 'BAD_STREAM');
    return json as TokenAnswer;
  }

  // Fallback refresh when a sealed secret carries only a refreshToken (without a live accessToken).
  async accessToken(refreshToken: string): Promise<string> {
    const answer = await this.token({ grant_type: 'refresh_token', refresh_token: refreshToken });
    if (typeof answer.access_token !== 'string' || !answer.access_token) throw new AdPlatformError('transient', 'NO_ACCESS_TOKEN');
    return answer.access_token;
  }

  async get(path: string, accessToken: string): Promise<Record<string, unknown>> {
    const response = await this.fetch(`https://ads-api.x.com/${this.version}${path}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
    });
    const rawText = await response.text().catch(() => '');
    let json: unknown = null;
    if (rawText) {
      try {
        json = parseJsonPreservingMicros(rawText);
      } catch {
        json = null;
      }
    }
    if (!response.ok) throw new XAdsHttpError(response.status, isRecord(json) ? json : null, rateLimitResetOf(response));
    if (!isRecord(json)) throw new AdPlatformError('transient', 'BAD_STREAM');
    return json;
  }
}

function rateLimitResetOf(response: Response): Date | undefined {
  const header = response.headers.get('x-rate-limit-reset');
  if (!header) return undefined;
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : undefined;
}

const expiryOf = (answer: TokenAnswer, now: Date): Date => {
  const seconds = Number(answer.expires_in);
  return new Date(now.getTime() + (Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_TOKEN_TTL_SECONDS) * 1000);
};

// Converts X Ads micro-currency integers (billed_charge_local_micro) to an exact decimal string via Decimal.
// Never uses JS floating-point division.
export function xMicrosToDecimal(value: unknown): string | null {
  const text = typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : typeof value === 'string' ? value : '';
  if (!/^\d{1,18}$/.test(text)) return null;
  return new D(text)
    .div(1_000_000)
    .toFixed()
    .replace(/(\.\d*?[1-9])0+$/, '$1')
    .replace(/\.0+$/, '');
}

function countOf(value: unknown): number | null {
  const text = typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : typeof value === 'string' ? value : '';
  return /^\d{1,15}$/.test(text) ? Number(text) : null;
}

function seriesOf(value: unknown): readonly unknown[] | null {
  if (Array.isArray(value)) return value;
  if (isRecord(value) && Array.isArray(value.metric)) return value.metric;
  return null;
}

function isValidDay(value: string): boolean {
  if (!DAY.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().startsWith(value);
}

const addDays = (day: string, days: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

// Converts YYYY-MM-DD 00:00:00 in an IANA time zone to its UTC ISO-8601 timestamp (YYYY-MM-DDTHH:MM:SSZ),
// resolving DST offsets independently for start and end boundaries.
export function localMidnightUtcIso(day: string, timeZone: string): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  let utcMs = Date.UTC(y, m - 1, d, 0, 0, 0);
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const targetAsUtc = Date.UTC(y, m - 1, d, 0, 0, 0);
  for (let pass = 0; pass < 2; pass++) {
    const parts = Object.fromEntries(fmt.formatToParts(new Date(utcMs)).map((p) => [p.type, p.value]));
    const zonedAsUtc = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour === '24' ? '0' : parts.hour),
      Number(parts.minute),
      Number(parts.second),
    );
    const diff = zonedAsUtc - targetAsUtc;
    if (diff === 0) break;
    utcMs -= diff;
  }
  return new Date(utcMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function dateChunks(from: string, to: string, maxDays: number = STATS_WINDOW_DAYS): Array<{ from: string; to: string; days: string[] }> {
  const chunks: Array<{ from: string; to: string; days: string[] }> = [];
  let cur = from;
  while (cur <= to) {
    const days: string[] = [];
    for (let i = 0; i < maxDays && cur <= to; i++) {
      days.push(cur);
      cur = addDays(cur, 1);
    }
    chunks.push({ from: days[0] as string, to: days[days.length - 1] as string, days });
  }
  return chunks;
}

function parseAccount(raw: unknown): AdPlatformAccount | null {
  if (!isRecord(raw)) return null;
  if (raw.deleted === true) return null;
  const id = typeof raw.id === 'string' && X_ACCOUNT_ID.test(raw.id) ? raw.id : null;
  const currency = typeof raw.currency === 'string' && /^[A-Z]{3}$/.test(raw.currency) ? raw.currency : null;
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

async function listAccounts(client: XAdsClient, accessToken: string): Promise<AdPlatformAccount[]> {
  const out: AdPlatformAccount[] = [];
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES && out.length < MAX_ACCOUNTS; page++) {
    const params = new URLSearchParams({ with_deleted: 'false', count: String(MAX_ACCOUNTS) });
    if (cursor) params.set('cursor', cursor);
    const json = await client.get(`/accounts?${params.toString()}`, accessToken);
    if (!Array.isArray(json.data)) throw new AdPlatformError('transient', 'BAD_STREAM');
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

async function listCampaigns(client: XAdsClient, accessToken: string, externalAccountId: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let truncated = false;
  for (let page = 0; page < MAX_PAGES; page++) {
    const params = new URLSearchParams({ count: '200', with_deleted: 'true' });
    if (cursor) params.set('cursor', cursor);
    const json = await client.get(`/accounts/${externalAccountId}/campaigns?${params.toString()}`, accessToken);
    if (!Array.isArray(json.data)) throw new AdPlatformError('transient', 'BAD_STREAM');
    for (const item of json.data) {
      if (!isRecord(item)) continue;
      const id = typeof item.id === 'string' && X_CAMPAIGN_ID.test(item.id) ? item.id : null;
      if (!id || names.has(id)) continue;
      if (names.size >= MAX_CAMPAIGNS) {
        truncated = true;
        break;
      }
      names.set(id, typeof item.name === 'string' ? item.name.slice(0, 300) : '');
    }
    if (truncated) break;
    const next = typeof json.next_cursor === 'string' && json.next_cursor ? json.next_cursor : undefined;
    if (!next || seenCursors.has(next)) break;
    if (page + 1 >= MAX_PAGES) {
      truncated = true;
      break;
    }
    seenCursors.add(next);
    cursor = next;
  }
  if (truncated) throw new AdPlatformError('transient', 'CAMPAIGNS_TRUNCATED');
  return names;
}

function parseStatsRows(
  json: Record<string, unknown>,
  level: 'account' | 'campaign',
  externalAccountId: string,
  days: readonly string[],
  campaignNames: ReadonlyMap<string, string>,
): AdDailyRow[] {
  if (!Array.isArray(json.data)) throw new AdPlatformError('transient', 'BAD_STREAM');
  const rows: AdDailyRow[] = [];
  for (const entity of json.data) {
    if (!isRecord(entity)) continue;
    if (typeof entity.id !== 'string') continue;
    const entityId = entity.id;
    if (level === 'account') {
      if (entityId !== externalAccountId) continue;
    } else if (!X_CAMPAIGN_ID.test(entityId)) {
      continue;
    }
    const idData = Array.isArray(entity.id_data) ? entity.id_data : [];
    const entry = idData.find((d) => isRecord(d) && d.segment == null && isRecord(d.metrics)) ?? idData.find((d) => isRecord(d) && isRecord(d.metrics));
    if (!isRecord(entry) || !isRecord(entry.metrics)) continue;
    const metrics = entry.metrics;
    const billing = seriesOf(metrics.billed_charge_local_micro);
    const impressionsSeries = seriesOf(metrics.impressions);
    const clicksSeries = seriesOf(metrics.clicks);
    const engagementsSeries = seriesOf(metrics.engagements);
    const purchasesSeries = seriesOf(metrics.conversion_purchases);
    const leadsSeries = seriesOf(metrics.leads);

    for (let i = 0; i < days.length; i++) {
      const day = days[i] as string;
      const rawMicro = billing?.[i];
      const spend = xMicrosToDecimal(rawMicro ?? 0);
      // Fail closed if a present billing value cannot be parsed cleanly (never drop a spend day and commit the window).
      if (spend === null) throw new AdPlatformError('transient', 'BAD_STREAM');
      const impressions = countOf(impressionsSeries?.[i] ?? 0);
      const clicks = countOf(clicksSeries?.[i] ?? 0);
      // Fail closed if present count values are malformed (never silently drop a day with valid spend).
      if (impressions === null || clicks === null) throw new AdPlatformError('transient', 'BAD_STREAM');

      const results: Record<string, string> = {};
      const engagements = countOf(engagementsSeries?.[i] ?? 0);
      const purchases = countOf(purchasesSeries?.[i] ?? 0);
      const leads = countOf(leadsSeries?.[i] ?? 0);
      if (engagements !== null && engagements > 0) results.engagements = String(engagements);
      if (clicks > 0) results.clicks = String(clicks);
      if (purchases !== null && purchases > 0) results.conversion_purchases = String(purchases);
      if (leads !== null && leads > 0) results.leads = String(leads);

      if (spend === '0' && impressions === 0 && clicks === 0 && Object.keys(results).length === 0) continue;

      rows.push({
        level,
        externalObjectId: entityId,
        objectName: level === 'account' ? '' : (campaignNames.get(entityId) ?? '').slice(0, 300),
        day,
        spend,
        impressions,
        clicks,
        reach: null,
        results,
      });
    }
  }
  return rows;
}

// Synthesizes account-level daily rows from campaign rows when X's ACCOUNT entity rejects or omits BILLING/WEB_CONVERSION.
function aggregateAccountRowsFromCampaigns(externalAccountId: string, campaignRows: readonly AdDailyRow[]): AdDailyRow[] {
  const byDay = new Map<string, { spend: Decimal; impressions: number; clicks: number; results: Map<string, number> }>();
  for (const row of campaignRows) {
    let acc = byDay.get(row.day);
    if (!acc) {
      acc = { spend: new D(0), impressions: 0, clicks: 0, results: new Map<string, number>() };
      byDay.set(row.day, acc);
    }
    acc.spend = acc.spend.plus(row.spend);
    acc.impressions += row.impressions;
    acc.clicks += row.clicks;
    for (const [k, v] of Object.entries(row.results)) {
      const n = Number(v);
      if (Number.isSafeInteger(n) && n > 0) acc.results.set(k, (acc.results.get(k) ?? 0) + n);
    }
  }
  return [...byDay.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([day, acc]) => ({
      level: 'account' as const,
      externalObjectId: externalAccountId,
      objectName: '',
      day,
      spend: acc.spend
        .toFixed()
        .replace(/(\.\d*?[1-9])0+$/, '$1')
        .replace(/\.0+$/, ''),
      impressions: acc.impressions,
      clicks: acc.clicks,
      reach: null,
      results: Object.fromEntries([...acc.results.entries()].map(([k, v]) => [k, String(v)])),
    }));
}

export type XAdsPlatformOptions = XAdsClientConfig & {
  fetch?: Fetch;
  now?: () => Date;
  version?: string;
};

export class XAdsPlatform implements AdPlatform {
  readonly id = X_ADS_PROVIDER;
  readonly hosts = X_ADS_HOSTS;
  readonly capabilities = X_ADS_CAPABILITIES;
  private readonly client: XAdsClient;
  private readonly hubBacked: boolean;
  private readonly now: () => Date;

  constructor(options: XAdsPlatformOptions) {
    this.hubBacked = 'hubBacked' in options && options.hubBacked === true;
    this.client = new XAdsClient(options, options.fetch, options.version);
    this.now = options.now ?? (() => new Date());
  }

  private async tokenFor(secret: string): Promise<string> {
    const parsed = parseSecret(secret, this.hubBacked);
    // Use the sealed live access token directly so runAdsSync() calling accounts() then readDaily() does not burn
    // X's single-use rotating refresh token; XAdsRefresher renews and re-seals tokens ahead of expiry.
    if (parsed.accessToken) return parsed.accessToken;
    return this.client.accessToken(parsed.refreshToken);
  }

  async account(secret: string, externalAccountId: string): Promise<AdPlatformAccount> {
    parseSecret(secret, this.hubBacked);
    if (!X_ACCOUNT_ID.test(externalAccountId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    try {
      const accessToken = await this.tokenFor(secret);
      const json = await this.client.get(`/accounts/${externalAccountId}`, accessToken);
      const parsed = parseAccount(json.data);
      if (!parsed || parsed.externalAccountId !== externalAccountId) throw new AdPlatformError('permission', 'ACCOUNT_NOT_REACHED');
      return parsed;
    } catch (error) {
      throw xAdsError(error, this.now);
    }
  }

  async accounts(secret: string, externalAccountId?: string): Promise<AdPlatformAccount[]> {
    parseSecret(secret, this.hubBacked);
    if (externalAccountId !== undefined && !X_ACCOUNT_ID.test(externalAccountId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    try {
      const accessToken = await this.tokenFor(secret);
      if (externalAccountId !== undefined) {
        const json = await this.client.get(`/accounts/${externalAccountId}`, accessToken);
        const parsed = parseAccount(json.data);
        return parsed && parsed.externalAccountId === externalAccountId ? [parsed] : [];
      }
      return await listAccounts(this.client, accessToken);
    } catch (error) {
      throw xAdsError(error, this.now);
    }
  }

  async readDaily(secret: string, externalAccountId: string, range: { from: string; to: string }): Promise<AdDailyRow[]> {
    parseSecret(secret, this.hubBacked);
    if (!X_ACCOUNT_ID.test(externalAccountId) || !isValidDay(range.from) || !isValidDay(range.to) || range.from > range.to) {
      throw new AdPlatformError('bad_request', 'BAD_RANGE');
    }
    const spanDays = Math.round((Date.parse(`${range.to}T00:00:00Z`) - Date.parse(`${range.from}T00:00:00Z`)) / DAY_MS) + 1;
    if (spanDays > MAX_READ_DAYS) throw new AdPlatformError('bad_request', 'BAD_RANGE');

    try {
      const accessToken = await this.tokenFor(secret);
      const acctJson = await this.client.get(`/accounts/${externalAccountId}`, accessToken);
      const acct = parseAccount(acctJson.data);
      if (!acct || acct.externalAccountId !== externalAccountId) throw new AdPlatformError('permission', 'ACCOUNT_NOT_REACHED');

      const campaignNames = await listCampaigns(this.client, accessToken, externalAccountId);
      const campaignIds = [...campaignNames.keys()];
      const rows: AdDailyRow[] = [];

      for (const chunk of dateChunks(range.from, range.to, STATS_WINDOW_DAYS)) {
        const startTime = localMidnightUtcIso(chunk.from, acct.timeZone);
        const endTime = localMidnightUtcIso(addDays(chunk.to, 1), acct.timeZone);
        const baseParams = {
          start_time: startTime,
          end_time: endTime,
          granularity: 'DAY',
          metric_groups: 'BILLING,ENGAGEMENT,WEB_CONVERSION',
          placement: 'ALL_ON_TWITTER',
        };

        let accountRows: AdDailyRow[] | null = null;
        try {
          const accountParams = new URLSearchParams({
            entity: 'ACCOUNT',
            entity_ids: externalAccountId,
            ...baseParams,
          });
          const accountJson = await this.client.get(`/stats/accounts/${externalAccountId}?${accountParams.toString()}`, accessToken);
          accountRows = parseStatsRows(accountJson, 'account', externalAccountId, chunk.days, campaignNames);
        } catch (error) {
          // X Ads v12 ACCOUNT entity may reject BILLING/WEB_CONVERSION with 400; fall back to aggregating campaign totals.
          if (error instanceof XAdsHttpError && error.status === 400) {
            accountRows = null;
          } else {
            throw error;
          }
        }

        const chunkCampaignRows: AdDailyRow[] = [];
        for (let offset = 0; offset < campaignIds.length; offset += STATS_ENTITY_BATCH) {
          const batch = campaignIds.slice(offset, offset + STATS_ENTITY_BATCH);
          const campaignParams = new URLSearchParams({
            entity: 'CAMPAIGN',
            entity_ids: batch.join(','),
            ...baseParams,
          });
          const campaignJson = await this.client.get(`/stats/accounts/${externalAccountId}?${campaignParams.toString()}`, accessToken);
          chunkCampaignRows.push(...parseStatsRows(campaignJson, 'campaign', externalAccountId, chunk.days, campaignNames));
        }

        const hasAccountSpend = accountRows !== null && accountRows.some((r) => r.spend !== '0');
        const hasCampaignSpend = chunkCampaignRows.some((r) => r.spend !== '0');
        if (accountRows === null || (!hasAccountSpend && hasCampaignSpend)) {
          rows.push(...aggregateAccountRowsFromCampaigns(externalAccountId, chunkCampaignRows));
        } else {
          rows.push(...accountRows);
        }
        rows.push(...chunkCampaignRows);
      }
      return rows;
    } catch (error) {
      throw xAdsError(error, this.now);
    }
  }
}

// Renews the two-hour X Ads OAuth 2.0 access token 30 minutes ahead of expiry and persists the rotated refresh token.
export class XAdsRefresher implements Refresher {
  readonly provider = X_ADS_PROVIDER;
  readonly horizonSeconds = 30 * 60;
  private readonly client: XAdsClient;
  private readonly now: () => Date;

  constructor(app: XAdsAppConfig, options: { fetch?: Fetch; now?: () => Date } = {}) {
    this.client = new XAdsClient(app, options.fetch);
    this.now = options.now ?? (() => new Date());
  }

  async refresh(secret: string): Promise<{ secret: string; expiresAt: Date | null } | { refused: string } | { failed: string }> {
    let parsed: XAdsSecret;
    try {
      parsed = parseSecret(secret);
    } catch {
      return { refused: 'NO_REFRESH_TOKEN' };
    }
    try {
      const answer = await this.client.token({ grant_type: 'refresh_token', refresh_token: parsed.refreshToken });
      if (typeof answer.access_token !== 'string' || !answer.access_token) return { failed: 'NO_ACCESS_TOKEN' };
      const next: XAdsSecret = {
        accessToken: answer.access_token,
        refreshToken: typeof answer.refresh_token === 'string' && answer.refresh_token ? answer.refresh_token : parsed.refreshToken,
      };
      return { secret: JSON.stringify(next), expiresAt: expiryOf(answer, this.now()) };
    } catch (error) {
      if (error instanceof XAdsHttpError && (error.oauth === 'invalid_client' || error.oauth === 'unauthorized_client')) {
        return { failed: error.oauth };
      }
      // X rejects revoked, expired, or reused refresh tokens with 400 invalid_request/invalid_grant or 401.
      if (error instanceof XAdsHttpError && (error.status === 400 || error.status === 401)) {
        return { refused: error.oauth ?? 'invalid_grant' };
      }
      return { failed: error instanceof XAdsHttpError ? (error.oauth ?? error.code ?? String(error.status)) : 'NETWORK' };
    }
  }
}

function connectorError(error: unknown, codeStep = false): ConnectorError {
  if (error instanceof ConnectorError) return error;
  if (error instanceof AdPlatformError) {
    if (error.kind === 'permission') return new ConnectorError('denied', 'X Ads refused the request', error.code);
    return new ConnectorError('provider', 'X Ads could not be read', error.code ?? error.kind);
  }
  if (error instanceof XAdsHttpError) {
    if (codeStep && error.status >= 400 && error.status < 500 && error.oauth !== 'invalid_client') {
      return new ConnectorError('invalid_grant', 'X Ads refused the authorization code', error.oauth ?? String(error.status));
    }
    const code = safeCode(error.oauth ?? error.code) ?? String(error.status);
    return new ConnectorError(error.status === 403 || error.status === 429 ? 'denied' : 'provider', 'X Ads refused the request', code);
  }
  return new ConnectorError('provider', 'X Ads could not be reached');
}

export class XAdsConnector implements OAuthConnector {
  readonly provider = X_ADS_PROVIDER;
  readonly pkce = true;
  private readonly client: XAdsClient;
  private readonly now: () => Date;

  constructor(app: XAdsAppConfig, options: { fetch?: Fetch; version?: string; now?: () => Date } = {}) {
    this.client = new XAdsClient(app, options.fetch, options.version);
    this.now = options.now ?? (() => new Date());
  }

  authorizeUrl(input: AuthorizeInput): string {
    const url = new URL('https://x.com/i/oauth2/authorize');
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', this.client.clientId);
    url.searchParams.set('redirect_uri', input.redirectUri);
    url.searchParams.set('scope', X_ADS_SCOPES.join(' '));
    url.searchParams.set('state', input.state);
    if (input.codeChallenge) {
      url.searchParams.set('code_challenge', input.codeChallenge);
      url.searchParams.set('code_challenge_method', 'S256');
    }
    return url.toString();
  }

  async exchange(input: ExchangeInput): Promise<ConnectedAccount[]> {
    if (!input.codeVerifier) throw new ConnectorError('invalid_grant', 'X Ads needs the PKCE verifier of the attempt');
    const answer = await this.client
      .token({
        grant_type: 'authorization_code',
        code: input.code,
        redirect_uri: input.redirectUri,
        code_verifier: input.codeVerifier,
      })
      .catch((error: unknown) => {
        throw connectorError(error, true);
      });
    if (typeof answer.access_token !== 'string' || !answer.access_token) throw new ConnectorError('provider', 'X Ads answered without an access token');
    if (typeof answer.refresh_token !== 'string' || !answer.refresh_token) throw new ConnectorError('provider', 'X Ads answered without a refresh token');
    const granted = typeof answer.scope === 'string' ? answer.scope.split(' ').filter(Boolean) : [];
    if (!X_ADS_SCOPES.every((s) => granted.includes(s))) throw new ConnectorError('denied', 'X did not grant the X Ads permissions', 'MISSING_PERMISSION');
    const accounts = await listAccounts(this.client, answer.access_token).catch((error: unknown) => {
      throw connectorError(xAdsError(error));
    });
    const secret = JSON.stringify({ accessToken: answer.access_token, refreshToken: answer.refresh_token } satisfies XAdsSecret);
    const expiresAt = expiryOf(answer, this.now());
    return accounts.map((a) => ({
      provider: X_ADS_PROVIDER,
      externalAccountId: a.externalAccountId,
      displayName: a.displayName,
      scopes: [...granted],
      expiresAt,
      secret,
    }));
  }
}
