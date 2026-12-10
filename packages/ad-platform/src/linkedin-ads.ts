// SPDX-License-Identifier: AGPL-3.0-only
// LinkedIn Ads, read only (ADR-0040, plan docs/plan/ads.md section 4, issue #7926): OAuth 2.0 3-legged connector
// (r_ads, r_ads_reporting) and daily spend/results reader using the versioned LinkedIn Marketing API.
//
// Reading only: every call is either OAuth token exchange/refresh on www.linkedin.com or a read-only GET on
// api.linkedin.com (ad accounts, ad campaigns, daily adAnalytics). Both hosts are allowlisted below; requests to any
// other host, plain http, embedded credentials, or redirects are refused before leaving.
import { Decimal } from 'decimal.js';
import type { AuthorizeInput, ConnectedAccount, ExchangeInput, Fetch, OAuthConnector } from '@ludy/channel';
import { ConnectorError, allowlistedFetch } from '@ludy/channel';
import { AdPlatformError, type AdDailyRow, type AdPlatform, type AdPlatformAccount, type AdPlatformCapabilities } from './index.ts';

export const LINKEDIN_ADS_PROVIDER = 'linkedin_ads' as const;
export const LINKEDIN_ADS_API_VERSION = '202605';
export const LINKEDIN_ADS_HOSTS = ['api.linkedin.com', 'www.linkedin.com'] as const;
export const LINKEDIN_ADS_SCOPES = ['r_ads', 'r_ads_reporting'] as const;
export const LINKEDIN_ACCOUNT_ID = /^\d{1,32}$/;

const CLIENT_ID = /^[A-Za-z0-9_-]{6,64}$/;
const CAMPAIGN_URN = /^urn:li:sponsoredCampaign:(\d{1,32})$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_CODE = /^[A-Za-z0-9_.]{1,64}$/;
const SPEND_DECIMAL = /^\d{1,16}(\.\d{1,6})?$/;
const MAX_ACCOUNTS = 200;
const MAX_CAMPAIGNS = 1000;
const PAGE_SIZE = 100;
const MAX_CHUNK_DAYS = 30;
const MAX_TOTAL_DAYS = 400;
const DAY_MS = 86_400_000;
const REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_LIFETIME_SECONDS = 60 * 86_400;
const RATE_LIMITED_DELAY_MS = 60 * 60_000;
const MAX_RETRY_AFTER_SECONDS = 24 * 3600;
const ANALYTICS_FIELDS = 'impressions,clicks,costInLocalCurrency,oneClickLeads,externalWebsiteConversions,dateRange,pivotValues';

const LINKEDIN_REVISION_DAYS = 30;
const LINKEDIN_CAPABILITIES: AdPlatformCapabilities = {
  revisionDays: LINKEDIN_REVISION_DAYS,
  resultKinds: ['leads', 'conversions', 'clicks'],
};

const safeCode = (value: unknown): string | undefined => (typeof value === 'string' && SAFE_CODE.test(value) ? value : undefined);
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!/^\d{1,6}$/.test(trimmed)) return undefined;
  const seconds = Number(trimmed);
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > MAX_RETRY_AFTER_SECONDS) return undefined;
  return seconds * 1000;
}

export interface LinkedInAdsAppConfig {
  clientId: string;
  clientSecret: string;
}

interface LinkedInAdsSecret {
  accessToken: string;
  refreshToken?: string;
}

function parseSecret(secret: string): LinkedInAdsSecret {
  let parsed: unknown;
  try {
    parsed = JSON.parse(secret);
  } catch {
    throw new AdPlatformError('token_expired', 'BAD_SECRET');
  }
  if (!isRecord(parsed)) throw new AdPlatformError('token_expired', 'BAD_SECRET');
  const accessToken = typeof parsed.accessToken === 'string' && parsed.accessToken ? parsed.accessToken : '';
  const refreshToken = typeof parsed.refreshToken === 'string' && parsed.refreshToken ? parsed.refreshToken : undefined;
  if (!accessToken && !refreshToken) throw new AdPlatformError('token_expired', 'BAD_SECRET');
  return refreshToken ? { accessToken, refreshToken } : { accessToken };
}

// A failure of LinkedIn's servers: only HTTP status, safe OAuth/service error code, and Retry-After are kept.
// Raw response text/messages are never retained.
class LinkedInAdsHttpError extends Error {
  readonly status: number;
  readonly oauth: string | undefined;
  readonly code: string | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(status: number, body: Record<string, unknown> | null, retryAfterHeader?: string | null) {
    super(`LinkedIn answered ${status}`);
    this.name = 'LinkedInAdsHttpError';
    this.status = status;
    this.oauth = safeCode(body?.error);
    const rawCode = body?.code ?? (typeof body?.serviceErrorCode === 'number' && Number.isSafeInteger(body.serviceErrorCode) ? String(body.serviceErrorCode) : body?.serviceErrorCode) ?? body?.error;
    this.code = safeCode(rawCode);
    this.retryAfterMs = parseRetryAfterMs(retryAfterHeader ?? null);
  }
}

// Safe code-only error mapping for the ads sync pipeline: never exposes raw LinkedIn response text.
export function linkedinAdsError(error: unknown, now: () => Date = () => new Date()): AdPlatformError {
  if (error instanceof AdPlatformError) return error;
  if (error instanceof LinkedInAdsHttpError) {
    const code = safeCode(error.oauth ?? error.code) ?? String(error.status);
    if (error.oauth === 'invalid_grant' || error.code === 'REVOKED_ACCESS_TOKEN' || error.code === 'EXPIRED_ACCESS_TOKEN' || error.status === 401) {
      return new AdPlatformError('token_expired', code);
    }
    if (error.oauth === 'invalid_client' || error.oauth === 'unauthorized_client' || error.status === 403) {
      return new AdPlatformError('permission', code);
    }
    if (error.status === 429) {
      return new AdPlatformError('rate_limited', code, new Date(now().getTime() + (error.retryAfterMs ?? RATE_LIMITED_DELAY_MS)));
    }
    if (error.status >= 500) return new AdPlatformError('transient', code);
    if (error.status === 400 || error.status === 404) return new AdPlatformError('bad_request', code);
    return new AdPlatformError('unknown', code);
  }
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError' || (error instanceof TypeError && /fetch failed/i.test(error.message)))) {
    return new AdPlatformError('transient', 'NETWORK');
  }
  return new AdPlatformError('unknown');
}

// Strictly allowlisted fetch for LinkedIn Ads: https, api.linkedin.com or www.linkedin.com only, no credentials, no redirects.
export function linkedinAdsHostsOnly(fetchImpl?: Fetch): Fetch {
  const guarded = allowlistedFetch(LINKEDIN_ADS_HOSTS, fetchImpl, REQUEST_TIMEOUT_MS);
  return async (input, init) => {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      throw new AdPlatformError('unknown', 'HOST_NOT_ALLOWED');
    }
    if (url.protocol !== 'https:' || !(LINKEDIN_ADS_HOSTS as readonly string[]).includes(url.host) || url.username !== '' || url.password !== '') {
      throw new AdPlatformError('unknown', 'HOST_NOT_ALLOWED');
    }
    return guarded(input, init);
  };
}

interface TokenAnswer {
  access_token?: unknown;
  expires_in?: unknown;
  refresh_token?: unknown;
  refresh_token_expires_in?: unknown;
  scope?: unknown;
}

class LinkedInAdsClient {
  private readonly fetch: Fetch;
  private readonly app: LinkedInAdsAppConfig;
  private readonly version: string;

  constructor(app: LinkedInAdsAppConfig, fetchImpl?: Fetch, version: string = LINKEDIN_ADS_API_VERSION) {
    if (!CLIENT_ID.test(app.clientId)) throw new Error('invalid LinkedIn Ads client id');
    if (!app.clientSecret) throw new Error('missing LinkedIn Ads client secret');
    if (!/^\d{6}$/.test(version)) throw new Error('invalid LinkedIn Ads API version');
    this.app = app;
    this.fetch = linkedinAdsHostsOnly(fetchImpl);
    this.version = version;
  }

  get clientId(): string {
    return this.app.clientId;
  }

  async token(form: Record<string, string>): Promise<TokenAnswer> {
    const response = await this.fetch('https://www.linkedin.com/oauth/v2/accessToken', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ client_id: this.app.clientId, client_secret: this.app.clientSecret, ...form }).toString(),
    });
    const json = (await response.json().catch(() => null)) as unknown;
    if (!response.ok) throw new LinkedInAdsHttpError(response.status, isRecord(json) ? json : null, response.headers.get('retry-after'));
    if (!isRecord(json)) throw new AdPlatformError('transient', 'BAD_RESPONSE');
    return json as TokenAnswer;
  }

  async refreshAccessToken(refreshToken: string): Promise<string> {
    const answer = await this.token({ grant_type: 'refresh_token', refresh_token: refreshToken });
    if (typeof answer.access_token !== 'string' || !answer.access_token) throw new AdPlatformError('transient', 'NO_ACCESS_TOKEN');
    return answer.access_token;
  }

  async get(path: string, accessToken: string): Promise<Record<string, unknown>> {
    const response = await this.fetch(`https://api.linkedin.com${path}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
        'LinkedIn-Version': this.version,
        'X-Restli-Protocol-Version': '2.0.0',
      },
    });
    const json = (await response.json().catch(() => null)) as unknown;
    if (!response.ok) throw new LinkedInAdsHttpError(response.status, isRecord(json) ? json : null, response.headers.get('retry-after'));
    if (!isRecord(json)) throw new AdPlatformError('transient', 'BAD_RESPONSE');
    return json;
  }
}

function isValidDay(day: string): boolean {
  if (!DAY.test(day)) return false;
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function dayToMs(day: string): number {
  return Date.parse(`${day}T00:00:00Z`);
}

function msToDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

// LinkedIn adAnalytics does not paginate, so split ranges into inclusive chunks of at most 30 days.
export function chunkDateRange(from: string, to: string, maxDays = MAX_CHUNK_DAYS): Array<{ from: string; to: string }> {
  const chunks: Array<{ from: string; to: string }> = [];
  const endMs = dayToMs(to);
  for (let startMs = dayToMs(from); startMs <= endMs; startMs += maxDays * DAY_MS) {
    const chunkEndMs = Math.min(startMs + (maxDays - 1) * DAY_MS, endMs);
    chunks.push({ from: msToDay(startMs), to: msToDay(chunkEndMs) });
  }
  return chunks;
}

function dateRangeParam(from: string, to: string): string {
  const [sY, sM, sD] = from.split('-').map(Number) as [number, number, number];
  const [eY, eM, eD] = to.split('-').map(Number) as [number, number, number];
  return `(start:(year:${sY},month:${sM},day:${sD}),end:(year:${eY},month:${eM},day:${eD}))`;
}

function formatSpendDecimal(value: unknown): string | null {
  if (value === undefined || value === null) return '0';
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  const trimmed = typeof value === 'string' ? value.trim() : String(value);
  if (!trimmed) return null;
  let dec: Decimal;
  try {
    dec = new Decimal(trimmed);
  } catch {
    return null;
  }
  if (!dec.isFinite() || dec.isNegative()) return null;
  const rounded = dec.toDecimalPlaces(6, Decimal.ROUND_HALF_UP).toFixed();
  const normalized = rounded.includes('.') ? rounded.replace(/0+$/, '').replace(/\.$/, '') : rounded;
  return SPEND_DECIMAL.test(normalized) ? normalized : null;
}

function countOf(value: unknown): number | null {
  if (value === undefined || value === null) return 0;
  const text = typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : typeof value === 'string' ? value.trim() : '';
  return /^\d{1,15}$/.test(text) ? Number(text) : null;
}

function dayFromDateRange(dateRange: unknown): string | null {
  if (!isRecord(dateRange) || !isRecord(dateRange.start)) return null;
  const { year, month, day } = dateRange.start;
  if (typeof year !== 'number' || typeof month !== 'number' || typeof day !== 'number') return null;
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  const formatted = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return isValidDay(formatted) ? formatted : null;
}

function parseAdAccount(raw: Record<string, unknown>, fallbackId?: string): AdPlatformAccount | null {
  const idVal = raw.id ?? fallbackId;
  const id = typeof idVal === 'number' && Number.isSafeInteger(idVal) && idVal > 0 ? String(idVal) : typeof idVal === 'string' ? idVal.trim() : '';
  if (!LINKEDIN_ACCOUNT_ID.test(id)) return null;
  if (raw.status === 'REMOVED' || raw.status === 'PENDING_DELETION') return null;
  const currency = typeof raw.currency === 'string' && /^[A-Z]{3}$/.test(raw.currency) ? raw.currency : null;
  if (!currency) return null;
  const tzRaw = typeof raw.timeZone === 'string' ? raw.timeZone.trim() : typeof raw.timezone === 'string' ? raw.timezone.trim() : '';
  const timeZone = tzRaw || 'UTC';
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 200) : `LinkedIn Ads account ${id}`;
  return { externalAccountId: id, displayName: name, currency, timeZone };
}

function hasNextLink(body: Record<string, unknown>, rowCount: number): boolean {
  if (rowCount === 0) return false;
  const paging = isRecord(body.paging) ? body.paging : null;
  const links = Array.isArray(paging?.links) ? paging.links : [];
  return links.some((l) => isRecord(l) && l.rel === 'next');
}

async function listAdAccounts(client: LinkedInAdsClient, accessToken: string): Promise<AdPlatformAccount[]> {
  const out: AdPlatformAccount[] = [];
  const seen = new Set<string>();
  let start = 0;
  for (let page = 0; page < MAX_ACCOUNTS / PAGE_SIZE && out.length < MAX_ACCOUNTS; page += 1) {
    const query = start === 0 ? `/rest/adAccounts?q=search&count=${PAGE_SIZE}` : `/rest/adAccounts?q=search&count=${PAGE_SIZE}&start=${start}`;
    const body = await client.get(query, accessToken);
    const elements = Array.isArray(body.elements) ? body.elements : [];
    for (const el of elements) {
      if (!isRecord(el)) continue;
      const parsed = parseAdAccount(el);
      if (parsed && !seen.has(parsed.externalAccountId)) {
        seen.add(parsed.externalAccountId);
        out.push(parsed);
      }
      if (out.length >= MAX_ACCOUNTS) break;
    }
    start += elements.length;
    if (elements.length === 0 || !hasNextLink(body, elements.length)) break;
  }
  return out;
}

async function listCampaignNames(client: LinkedInAdsClient, accessToken: string, externalAccountId: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  let start = 0;
  for (let page = 0; page < MAX_CAMPAIGNS / PAGE_SIZE; page += 1) {
    const query =
      start === 0
        ? `/rest/adAccounts/${externalAccountId}/adCampaigns?q=search&count=${PAGE_SIZE}`
        : `/rest/adAccounts/${externalAccountId}/adCampaigns?q=search&count=${PAGE_SIZE}&start=${start}`;
    const body = await client.get(query, accessToken);
    const elements = Array.isArray(body.elements) ? body.elements : [];
    for (const el of elements) {
      if (!isRecord(el)) continue;
      const id = typeof el.id === 'number' && Number.isSafeInteger(el.id) && el.id > 0 ? String(el.id) : typeof el.id === 'string' ? el.id.trim() : '';
      if (!LINKEDIN_ACCOUNT_ID.test(id)) continue;
      if (typeof el.name === 'string' && el.name.trim()) {
        names.set(id, el.name.trim().slice(0, 300));
      }
    }
    start += elements.length;
    if (elements.length === 0 || !hasNextLink(body, elements.length)) break;
  }
  return names;
}

function resultsOf(leads: number, conversions: number, clicks: number): Record<string, string> {
  const out: Record<string, string> = {};
  if (leads > 0) out.leads = String(leads);
  if (conversions > 0) out.conversions = String(conversions);
  if (clicks > 0) out.clicks = String(clicks);
  return out;
}

function rowOf(
  el: Record<string, unknown>,
  level: 'account' | 'campaign',
  externalAccountId: string,
  campaignNames: ReadonlyMap<string, string>,
  range: { from: string; to: string },
): AdDailyRow | null {
  const day = dayFromDateRange(el.dateRange);
  if (day === null || day < range.from || day > range.to) return null;
  const spend = formatSpendDecimal(el.costInLocalCurrency);
  const impressions = countOf(el.impressions);
  const clicks = countOf(el.clicks);
  const leads = countOf(el.oneClickLeads);
  const conversions = countOf(el.externalWebsiteConversions);
  if (spend === null || impressions === null || clicks === null || leads === null || conversions === null) return null;

  let externalObjectId = externalAccountId;
  let objectName = '';
  if (level === 'campaign') {
    const pivot = Array.isArray(el.pivotValues) ? el.pivotValues[0] : el.pivotValue;
    const match = typeof pivot === 'string' ? CAMPAIGN_URN.exec(pivot) : null;
    if (!match?.[1]) return null;
    externalObjectId = match[1];
    objectName = campaignNames.get(externalObjectId) ?? '';
  }

  return {
    level,
    externalObjectId,
    objectName,
    day,
    spend,
    impressions,
    clicks,
    reach: null,
    results: resultsOf(leads, conversions, clicks),
  };
}

export interface LinkedInAdsPlatformOptions extends LinkedInAdsAppConfig {
  fetch?: Fetch;
  now?: () => Date;
  version?: string;
}

export class LinkedInAdsPlatform implements AdPlatform {
  readonly id = LINKEDIN_ADS_PROVIDER;
  readonly hosts = LINKEDIN_ADS_HOSTS;
  readonly capabilities = LINKEDIN_CAPABILITIES;
  private readonly client: LinkedInAdsClient;
  private readonly now: () => Date;

  constructor(options: LinkedInAdsPlatformOptions) {
    this.client = new LinkedInAdsClient(options, options.fetch, options.version);
    this.now = options.now ?? (() => new Date());
  }

  private async resolveAccessToken(secret: string): Promise<string> {
    const parsed = parseSecret(secret);
    if (parsed.refreshToken) return this.client.refreshAccessToken(parsed.refreshToken);
    return parsed.accessToken;
  }

  async account(secret: string, externalAccountId: string): Promise<AdPlatformAccount | null> {
    if (!LINKEDIN_ACCOUNT_ID.test(externalAccountId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    try {
      const accessToken = await this.resolveAccessToken(secret);
      const raw = await this.client.get(`/rest/adAccounts/${externalAccountId}`, accessToken);
      return parseAdAccount(raw, externalAccountId);
    } catch (error) {
      throw linkedinAdsError(error, this.now);
    }
  }

  async accounts(secret: string, externalAccountId?: string): Promise<AdPlatformAccount[]> {
    if (externalAccountId !== undefined) {
      const single = await this.account(secret, externalAccountId);
      return single ? [single] : [];
    }
    try {
      const accessToken = await this.resolveAccessToken(secret);
      return await listAdAccounts(this.client, accessToken);
    } catch (error) {
      throw linkedinAdsError(error, this.now);
    }
  }

  async readDaily(secret: string, externalAccountId: string, range: { from: string; to: string }): Promise<AdDailyRow[]> {
    if (!LINKEDIN_ACCOUNT_ID.test(externalAccountId) || !isValidDay(range.from) || !isValidDay(range.to) || range.from > range.to) {
      throw new AdPlatformError('bad_request', 'BAD_RANGE');
    }
    const totalDays = Math.round((dayToMs(range.to) - dayToMs(range.from)) / DAY_MS) + 1;
    if (totalDays > MAX_TOTAL_DAYS) throw new AdPlatformError('bad_request', 'BAD_RANGE');

    try {
      const accessToken = await this.resolveAccessToken(secret);
      const chunks = chunkDateRange(range.from, range.to, MAX_CHUNK_DAYS);
      const accountUrn = `urn%3Ali%3AsponsoredAccount%3A${externalAccountId}`;
      const accountElements: Record<string, unknown>[] = [];
      const campaignElements: Record<string, unknown>[] = [];

      for (const chunk of chunks) {
        const dr = dateRangeParam(chunk.from, chunk.to);
        const accountBody = await this.client.get(
          `/rest/adAnalytics?q=analytics&pivot=ACCOUNT&timeGranularity=DAILY&dateRange=${dr}&accounts=List(${accountUrn})&fields=${ANALYTICS_FIELDS}`,
          accessToken,
        );
        if (Array.isArray(accountBody.elements)) {
          for (const el of accountBody.elements) {
            if (isRecord(el)) accountElements.push(el);
          }
        }
        const campaignBody = await this.client.get(
          `/rest/adAnalytics?q=analytics&pivot=CAMPAIGN&timeGranularity=DAILY&dateRange=${dr}&accounts=List(${accountUrn})&fields=${ANALYTICS_FIELDS}`,
          accessToken,
        );
        if (Array.isArray(campaignBody.elements)) {
          for (const el of campaignBody.elements) {
            if (isRecord(el)) campaignElements.push(el);
          }
        }
      }

      const campaignNames = campaignElements.length > 0 ? await listCampaignNames(this.client, accessToken, externalAccountId) : new Map<string, string>();
      const rows: AdDailyRow[] = [];
      const seen = new Set<string>();
      for (const el of accountElements) {
        const row = rowOf(el, 'account', externalAccountId, campaignNames, range);
        if (!row) continue;
        const key = `account\u0000${row.externalObjectId}\u0000${row.day}`;
        if (!seen.has(key)) {
          seen.add(key);
          rows.push(row);
        }
      }
      for (const el of campaignElements) {
        const row = rowOf(el, 'campaign', externalAccountId, campaignNames, range);
        if (!row) continue;
        const key = `campaign\u0000${row.externalObjectId}\u0000${row.day}`;
        if (!seen.has(key)) {
          seen.add(key);
          rows.push(row);
        }
      }
      return rows;
    } catch (error) {
      throw linkedinAdsError(error, this.now);
    }
  }
}

function connectorError(error: unknown, codeStep = false): ConnectorError {
  if (error instanceof ConnectorError) return error;
  if (error instanceof AdPlatformError) {
    if (error.kind === 'permission') return new ConnectorError('denied', 'LinkedIn refused the request', error.code);
    return new ConnectorError('provider', 'LinkedIn could not be read', error.code ?? error.kind);
  }
  if (error instanceof LinkedInAdsHttpError) {
    if (codeStep && (error.oauth === 'invalid_grant' || (error.status >= 400 && error.status < 500 && error.status !== 403 && error.status !== 429))) {
      return new ConnectorError('invalid_grant', 'LinkedIn refused the authorization code', error.oauth ?? error.code ?? String(error.status));
    }
    const code = safeCode(error.oauth ?? error.code) ?? String(error.status);
    return new ConnectorError(error.status === 403 || error.status === 429 ? 'denied' : 'provider', 'LinkedIn refused the request', code);
  }
  return new ConnectorError('provider', 'LinkedIn could not be reached');
}

export class LinkedInAdsConnector implements OAuthConnector {
  readonly provider = LINKEDIN_ADS_PROVIDER;
  readonly pkce = false;
  private readonly client: LinkedInAdsClient;
  private readonly now: () => Date;

  constructor(app: LinkedInAdsAppConfig, options: { fetch?: Fetch; version?: string; now?: () => Date } = {}) {
    this.client = new LinkedInAdsClient(app, options.fetch, options.version);
    this.now = options.now ?? (() => new Date());
  }

  authorizeUrl(input: AuthorizeInput): string {
    const url = new URL('https://www.linkedin.com/oauth/v2/authorization');
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', this.client.clientId);
    url.searchParams.set('redirect_uri', input.redirectUri);
    url.searchParams.set('state', input.state);
    url.searchParams.set('scope', LINKEDIN_ADS_SCOPES.join(' '));
    return url.toString();
  }

  async exchange(input: ExchangeInput): Promise<ConnectedAccount[]> {
    const answer = await this.client
      .token({ grant_type: 'authorization_code', code: input.code, redirect_uri: input.redirectUri })
      .catch((error: unknown) => {
        throw connectorError(error, true);
      });
    if (typeof answer.access_token !== 'string' || !answer.access_token) {
      throw new ConnectorError('provider', 'LinkedIn answered without an access token');
    }
    const granted = typeof answer.scope === 'string' ? answer.scope.split(/[ ,]+/).filter(Boolean) : [...LINKEDIN_ADS_SCOPES];
    if (!LINKEDIN_ADS_SCOPES.every((s) => granted.includes(s))) {
      throw new ConnectorError('denied', 'LinkedIn did not grant the LinkedIn Ads permissions', 'MISSING_PERMISSION');
    }
    const refreshToken = typeof answer.refresh_token === 'string' && answer.refresh_token ? answer.refresh_token : undefined;
    const accounts = await listAdAccounts(this.client, answer.access_token).catch((error: unknown) => {
      throw connectorError(error);
    });
    const secret = JSON.stringify({ accessToken: answer.access_token, ...(refreshToken ? { refreshToken } : {}) } satisfies LinkedInAdsSecret);
    let expiresAt: Date | null;
    if (refreshToken) {
      const refreshSeconds = Number(answer.refresh_token_expires_in);
      expiresAt = Number.isFinite(refreshSeconds) && refreshSeconds > 0 && refreshSeconds <= 366 * 86_400 ? new Date(this.now().getTime() + refreshSeconds * 1000) : null;
    } else {
      const seconds = Number(answer.expires_in);
      const lifetime = Number.isFinite(seconds) && seconds > 0 && seconds <= 366 * 86_400 ? seconds : DEFAULT_LIFETIME_SECONDS;
      expiresAt = new Date(this.now().getTime() + lifetime * 1000);
    }
    return accounts.map((a) => ({
      provider: LINKEDIN_ADS_PROVIDER,
      externalAccountId: a.externalAccountId,
      displayName: a.displayName,
      scopes: [...granted],
      expiresAt,
      secret,
    }));
  }
}
