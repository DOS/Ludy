// SPDX-License-Identifier: AGPL-3.0-only
// TikTok Ads, read only (ADR-0040, plan docs/plan/ads.md sections 4 and 5, issue #7924, slice C), written from
// TikTok for Business Marketing API v1.3 docs. Each deployment configures its TikTok for Business app credentials
// (CHANNEL_TIKTOK_ADS_APP_ID and CHANNEL_TIKTOK_ADS_APP_SECRET). The connection is one channel connection per
// TikTok Ads advertiser account (ADR-0025): TikTok Business Portal OAuth returns an `auth_code`, exchanged server-side
// for an access token and authorized advertiser IDs; `advertiser/info/` names each account, its currency and time zone.
//
// Reading only: every request is POST `oauth2/access_token/` (code exchange), or read-only GETs to `advertiser/info/`,
// `report/integrated/get/` (chunked <= 30 days, paginated, STATUS_ALL for campaigns), and `campaign/get/` (batched
// campaign names including deleted campaigns). A test pins the single allowlisted host (`business-api.tiktok.com`),
// pinned version (`v1.3`), and that no write endpoint exists.
// Money is formatted strictly via Decimal (decimal.js) from JSON decimal strings, never JS floats.
import { Decimal } from 'decimal.js';
import type { AuthorizeInput, ConnectedAccount, ExchangeInput, Fetch, OAuthConnector } from '@ludy/channel';
import { ConnectorError, allowlistedFetch } from '@ludy/channel';
import { AdPlatformError, type AdDailyRow, type AdPlatform, type AdPlatformAccount, type AdPlatformCapabilities } from './index.ts';

export const TIKTOK_ADS_PROVIDER = 'tiktok_ads' as const;
export const TIKTOK_ADS_SCOPES = ['reporting'] as const;
export const TIKTOK_ADS_API_VERSION = 'v1.3';
export const TIKTOK_ADS_HOSTS = ['business-api.tiktok.com'] as const;
export const TIKTOK_ADVERTISER_ID = /^\d{1,32}$/;

const APP_ID = /^[0-9A-Za-z_-]{4,64}$/;
const API_VERSION = /^v\d{1,3}(\.\d{1,2})?$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const STAT_TIME_DAY = /^(\d{4}-\d{2}-\d{2})(?:\s+\d{2}:\d{2}:\d{2})?$/;
const CAMPAIGN_ID = /^\d{1,32}$/;
const OFFSET_TZ = /^(?:UTC|GMT)\s*([+-])(\d{1,2})(?::?00)?$/i;
const MAX_ACCOUNTS = 200;
const ADVERTISER_INFO_BATCH = 100;
const MAX_REPORT_DAYS = 30;
const REPORT_PAGE_SIZE = 1000;
const MAX_REPORT_PAGES = 100;
const CAMPAIGN_BATCH = 100;
const CAMPAIGN_PAGE_SIZE = 1000;
const MAX_CAMPAIGN_PAGES = 20;
const MAX_CAMPAIGNS_MAPPED = 20_000;
const REQUEST_TIMEOUT_MS = 30_000;
const RATE_LIMITED_DELAY_MS = 10 * 60_000;
const DAY_MS = 86_400_000;
const MAX_TIMEZONE_LEN = 64;

const TIKTOK_REVISION_DAYS = 28;
const TIKTOK_CAPABILITIES: AdPlatformCapabilities = {
  revisionDays: TIKTOK_REVISION_DAYS,
  resultKinds: ['conversion', 'complete_payment', 'lead', 'clicks'],
};
const READ_ONLY_SCOPE_NAMES = new Set(['reporting', 'report.read', 'advertiser.read', 'ad.read', 'campaign.read']);

const ADVERTISER_FIELDS = JSON.stringify(['advertiser_id', 'name', 'currency', 'timezone', 'display_timezone', 'status']);
const REPORT_METRICS = JSON.stringify(['spend', 'impressions', 'clicks', 'reach', 'conversion', 'complete_payment', 'form', 'onsite_form']);
const CAMPAIGN_REPORT_FILTERING = JSON.stringify([{ field_name: 'campaign_status', filter_type: 'IN', filter_value: JSON.stringify(['STATUS_ALL']) }]);
const CAMPAIGN_FIELDS = JSON.stringify(['campaign_id', 'campaign_name']);
const D = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);
const objectOf = (value: unknown): Json => (isRecord(value) ? value : {});

export interface TikTokAdsAppConfig {
  appId: string;
  appSecret: string;
}

export interface TikTokAdsPlatformOptions {
  fetch?: Fetch;
  now?: () => Date;
  version?: string;
}

interface TikTokAdsSecret {
  accessToken: string;
}

function parseSecret(secret: string): TikTokAdsSecret {
  let parsed: unknown;
  try {
    parsed = JSON.parse(secret);
  } catch {
    throw new AdPlatformError('token_expired', 'BAD_SECRET');
  }
  const token = (parsed as { accessToken?: unknown } | null)?.accessToken;
  if (typeof token !== 'string' || !token) throw new AdPlatformError('token_expired', 'BAD_SECRET');
  return { accessToken: token };
}

// A failure from TikTok's servers: HTTP status and numeric API code only. Raw message text is never stored or exposed.
class TikTokAdsHttpError extends Error {
  readonly status: number;
  readonly apiCode: number | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(status: number, apiCode: number | undefined, retryAfterMs: number | undefined) {
    super(`TikTok answered ${status}`);
    this.name = 'TikTokAdsHttpError';
    this.status = status;
    this.apiCode = apiCode;
    this.retryAfterMs = retryAfterMs;
  }
}

// Safe code-only error mapping per TikTok Marketing API v1.3 return codes:
// 40102/40104/40105 / HTTP 401 -> token_expired; 40001/40002 / HTTP 403 -> permission;
// 40100 (QPS rate limit) / 51021 / HTTP 429 -> rate_limited; 5xxxx / HTTP >= 500 -> transient.
// Raw TikTok message text is never exposed.
export function tiktokAdsError(error: unknown, now: () => Date = () => new Date()): AdPlatformError {
  if (error instanceof AdPlatformError) return error;
  if (error instanceof TikTokAdsHttpError) {
    const apiCode = error.apiCode;
    const code = apiCode !== undefined ? String(apiCode) : String(error.status);
    if (apiCode === 40102 || apiCode === 40104 || apiCode === 40105 || error.status === 401) {
      return new AdPlatformError('token_expired', code);
    }
    if (apiCode === 40001 || apiCode === 40002 || error.status === 403) {
      return new AdPlatformError('permission', code);
    }
    if (apiCode === 40100 || apiCode === 51021 || error.status === 429) {
      const wait = error.retryAfterMs !== undefined && error.retryAfterMs > 0 ? error.retryAfterMs : RATE_LIMITED_DELAY_MS;
      return new AdPlatformError('rate_limited', code, new Date(now().getTime() + wait));
    }
    if (error.status >= 500 || (apiCode !== undefined && apiCode >= 50000 && apiCode < 60000)) {
      return new AdPlatformError('transient', code);
    }
    if (error.status === 400 || error.status === 404 || (apiCode !== undefined && apiCode >= 40000 && apiCode < 50000)) {
      return new AdPlatformError('bad_request', code);
    }
    return new AdPlatformError('unknown', code);
  }
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError' || (error instanceof TypeError && /fetch failed/i.test(error.message)))) {
    return new AdPlatformError('transient', 'NETWORK');
  }
  return new AdPlatformError('unknown');
}

// Allowlisted fetch bound strictly to business-api.tiktok.com over HTTPS, no embedded credentials, no redirects, 30s timeout.
export function tiktokHostsOnly(fetchImpl?: Fetch): Fetch {
  const guarded = allowlistedFetch(TIKTOK_ADS_HOSTS, fetchImpl, REQUEST_TIMEOUT_MS);
  return async (input, init) => {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      throw new AdPlatformError('unknown', 'HOST_NOT_ALLOWED');
    }
    if (url.protocol !== 'https:' || !(TIKTOK_ADS_HOSTS as readonly string[]).includes(url.host) || url.username !== '' || url.password !== '') {
      throw new AdPlatformError('unknown', 'HOST_NOT_ALLOWED');
    }
    return guarded(input, init);
  };
}

function parseRetryAfterMs(response: Response): number | undefined {
  const header = response.headers.get('retry-after');
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d{1,6}$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return seconds > 0 ? seconds * 1000 : undefined;
  }
  return undefined;
}

async function readTikTokJson(response: Response): Promise<Json> {
  const json = (await response.json().catch(() => null)) as unknown;
  const retryAfterMs = parseRetryAfterMs(response);
  const body = isRecord(json) ? json : null;
  const apiCode = typeof body?.code === 'number' && Number.isSafeInteger(body.code) ? body.code : undefined;
  if (!response.ok) throw new TikTokAdsHttpError(response.status, apiCode, retryAfterMs);
  if (!body || apiCode === undefined) throw new AdPlatformError('transient', 'BAD_RESPONSE');
  if (apiCode !== 0) throw new TikTokAdsHttpError(response.status, apiCode, retryAfterMs);
  return body;
}

function isValidDay(day: string): boolean {
  if (!DAY.test(day)) return false;
  const ms = Date.parse(`${day}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().startsWith(day);
}

const dayMs = (day: string): number => Date.parse(`${day}T00:00:00Z`);
const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

// Splits an inclusive YYYY-MM-DD range into slices of at most `maxDays` days (TikTok basic reporting cap is 30 days).
export function tiktokChunkDateRange(from: string, to: string, maxDays = MAX_REPORT_DAYS): Array<{ from: string; to: string }> {
  if (!Number.isInteger(maxDays) || maxDays < 1 || !isValidDay(from) || !isValidDay(to) || from > to) {
    throw new AdPlatformError('bad_request', 'BAD_RANGE');
  }
  const chunks: Array<{ from: string; to: string }> = [];
  let cur = dayMs(from);
  const end = dayMs(to);
  while (cur <= end) {
    const chunkEnd = Math.min(cur + (maxDays - 1) * DAY_MS, end);
    chunks.push({ from: isoDay(cur), to: isoDay(chunkEnd) });
    cur = chunkEnd + DAY_MS;
  }
  return chunks;
}

// Formats a non-negative decimal string strictly via Decimal (decimal.js); rejects JS numbers so amounts never pass through IEEE-754 floats.
export function tiktokDecimalOf(value: unknown, decimals: number, maxIntDigits = 16): string | null {
  if (typeof value !== 'string' || !Number.isInteger(decimals) || decimals < 0 || !Number.isInteger(maxIntDigits) || maxIntDigits < 1) {
    return null;
  }
  const trimmed = value.trim();
  const pattern = new RegExp(`^\\d{1,${maxIntDigits}}(\\.\\d+)?$`);
  if (!pattern.test(trimmed)) return null;
  const formatted = new D(trimmed).toFixed(decimals, D.ROUND_HALF_UP);
  const rounded = decimals === 0 ? formatted : formatted.replace(/\.?0+$/, '');
  return pattern.test(rounded) ? rounded : null;
}

function countOf(value: unknown): number | null {
  const text = typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : typeof value === 'string' ? value.trim() : '';
  return /^\d{1,15}$/.test(text) ? Number(text) : null;
}

function advertiserIdOf(value: unknown): string | null {
  const text = typeof value === 'string' ? value.trim() : typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : '';
  return TIKTOK_ADVERTISER_ID.test(text) ? text : null;
}

function dayOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = STAT_TIME_DAY.exec(value.trim());
  if (!match) return null;
  const day = match[1] as string;
  return isValidDay(day) ? day : null;
}

function isValidIanaTimeZone(value: string): boolean {
  if (!value || value.length > MAX_TIMEZONE_LEN) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

// TikTok v1.3 advertiser/info/ returns IANA zones in `display_timezone` (e.g. `Asia/Ho_Chi_Minh`) and often returns
// UTC offsets in `timezone` (e.g. `UTC+07:00`). Prefer valid IANA `display_timezone`, then IANA `timezone`, then map
// whole-hour UTC/GMT offsets to valid IANA `Etc/GMT` zones (POSIX sign inverted: UTC+7 -> Etc/GMT-7).
export function normalizeTikTokTimeZone(raw: Json): string | null {
  for (const field of [raw.display_timezone, raw.timezone]) {
    if (typeof field !== 'string') continue;
    const trimmed = field.trim();
    if (isValidIanaTimeZone(trimmed)) return trimmed;
  }
  if (typeof raw.timezone === 'string') {
    const match = OFFSET_TZ.exec(raw.timezone.trim());
    if (match) {
      const sign = match[1] as '+' | '-';
      const hours = Number(match[2]);
      if (hours === 0) return 'UTC';
      const candidate = `Etc/GMT${sign === '+' ? '-' : '+'}${hours}`;
      if (isValidIanaTimeZone(candidate)) return candidate;
    }
  }
  return null;
}

function sumResultMetrics(values: readonly unknown[]): string | null {
  let total = new D(0);
  let seen = false;
  for (const raw of values) {
    if (raw === undefined || raw === null || raw === '') continue;
    const text = tiktokDecimalOf(raw, 4, 15);
    if (text === null) return null;
    total = total.plus(text);
    seen = true;
  }
  if (!seen || !total.greaterThan(0)) return '';
  const formatted = total.toFixed(4, D.ROUND_HALF_UP).replace(/\.?0+$/, '');
  return /^\d{1,15}(\.\d{1,4})?$/.test(formatted) ? formatted : null;
}

function resultsOf(metrics: Json, clicks: number): Record<string, string> | null {
  const out: Record<string, string> = {};
  const conversion = sumResultMetrics([metrics.conversion]);
  const completePayment = sumResultMetrics([metrics.complete_payment]);
  // Count both website form (`form`) and TikTok Instant Form (`onsite_form`) submissions under `lead`.
  const lead = sumResultMetrics([metrics.form, metrics.onsite_form]);
  if (conversion === null || completePayment === null || lead === null) return null;
  if (conversion) out.conversion = conversion;
  if (completePayment) out.complete_payment = completePayment;
  if (lead) out.lead = lead;
  if (clicks > 0) out.clicks = String(clicks);
  return out;
}

function rowOf(raw: Json, level: 'account' | 'campaign', accountId: string): AdDailyRow | null {
  const dimensions = objectOf(raw.dimensions);
  const metrics = objectOf(raw.metrics);
  const day = dayOf(dimensions.stat_time_day);
  const spend = tiktokDecimalOf(metrics.spend ?? '0', 6, 16);
  const impressions = countOf(metrics.impressions ?? '0');
  const clicks = countOf(metrics.clicks ?? '0');
  if (day === null || spend === null || impressions === null || clicks === null) return null;
  const reachRaw = metrics.reach;
  const reach = reachRaw === undefined || reachRaw === null || reachRaw === '' ? null : countOf(reachRaw);
  if (reachRaw !== undefined && reachRaw !== null && reachRaw !== '' && reach === null) return null;
  const results = resultsOf(metrics, clicks);
  if (results === null) return null;
  const campaignIdRaw = dimensions.campaign_id;
  const campaignIdText = typeof campaignIdRaw === 'string' ? campaignIdRaw.trim() : typeof campaignIdRaw === 'number' && Number.isSafeInteger(campaignIdRaw) ? String(campaignIdRaw) : '';
  const campaignId = CAMPAIGN_ID.test(campaignIdText) ? campaignIdText : null;
  if (level === 'campaign' && campaignId === null) return null;
  return {
    level,
    externalObjectId: level === 'account' ? accountId : (campaignId as string),
    objectName: '',
    day,
    spend,
    impressions,
    clicks,
    reach,
    results,
  };
}

interface AdvertiserInfoRow {
  externalAccountId: string;
  displayName: string;
  currency: string | null;
  timeZone: string | null;
}

function parseAdvertiserInfo(raw: Json): AdvertiserInfoRow | null {
  const id = advertiserIdOf(raw.advertiser_id);
  if (id === null) return null;
  const displayName = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 200) : `TikTok Ads account ${id}`;
  const currency = typeof raw.currency === 'string' && /^[A-Z]{3}$/.test(raw.currency) ? raw.currency : null;
  const timeZone = normalizeTikTokTimeZone(raw);
  return { externalAccountId: id, displayName, currency, timeZone };
}

class TikTokAdsReader {
  private readonly fetch: Fetch;
  private readonly version: string;

  constructor(fetchImpl?: Fetch, version: string = TIKTOK_ADS_API_VERSION) {
    if (!API_VERSION.test(version)) throw new Error('invalid TikTok Ads API version');
    this.fetch = tiktokHostsOnly(fetchImpl);
    this.version = version;
  }

  async advertiserInfo(accessToken: string, advertiserIds: readonly string[]): Promise<AdvertiserInfoRow[]> {
    const out: AdvertiserInfoRow[] = [];
    const seen = new Set<string>();
    const ids = advertiserIds.filter((id) => TIKTOK_ADVERTISER_ID.test(id)).slice(0, MAX_ACCOUNTS);
    for (let i = 0; i < ids.length; i += ADVERTISER_INFO_BATCH) {
      const batch = ids.slice(i, i + ADVERTISER_INFO_BATCH);
      const params = new URLSearchParams({
        advertiser_ids: JSON.stringify(batch),
        fields: ADVERTISER_FIELDS,
      });
      const response = await this.fetch(`https://business-api.tiktok.com/open_api/${this.version}/advertiser/info/?${params.toString()}`, {
        method: 'GET',
        headers: { 'Access-Token': accessToken, accept: 'application/json' },
      });
      const body = await readTikTokJson(response);
      const list = objectOf(body.data).list;
      if (!Array.isArray(list)) throw new AdPlatformError('transient', 'BAD_RESPONSE');
      for (const item of list) {
        if (!isRecord(item)) throw new AdPlatformError('transient', 'BAD_RESPONSE');
        const parsed = parseAdvertiserInfo(item);
        if (parsed && !seen.has(parsed.externalAccountId)) {
          seen.add(parsed.externalAccountId);
          out.push(parsed);
        }
      }
    }
    return out;
  }

  async reportIntegrated(
    accessToken: string,
    advertiserId: string,
    range: { from: string; to: string },
    level: 'account' | 'campaign',
  ): Promise<AdDailyRow[]> {
    const dataLevel = level === 'account' ? 'AUCTION_ADVERTISER' : 'AUCTION_CAMPAIGN';
    const dimensions = level === 'account' ? JSON.stringify(['stat_time_day']) : JSON.stringify(['campaign_id', 'stat_time_day']);
    const out: AdDailyRow[] = [];
    for (let page = 1; page <= MAX_REPORT_PAGES; page++) {
      const params = new URLSearchParams({
        advertiser_id: advertiserId,
        service_type: 'AUCTION',
        report_type: 'BASIC',
        data_level: dataLevel,
        dimensions,
        metrics: REPORT_METRICS,
        start_date: range.from,
        end_date: range.to,
        page: String(page),
        page_size: String(REPORT_PAGE_SIZE),
        ...(level === 'campaign' ? { filtering: CAMPAIGN_REPORT_FILTERING } : {}),
      });
      const response = await this.fetch(`https://business-api.tiktok.com/open_api/${this.version}/report/integrated/get/?${params.toString()}`, {
        method: 'GET',
        headers: { 'Access-Token': accessToken, accept: 'application/json' },
      });
      const body = await readTikTokJson(response);
      const data = objectOf(body.data);
      // Require an explicit list array and valid rows so a malformed response never wipes stored spend in the window.
      if (!Array.isArray(data.list)) throw new AdPlatformError('transient', 'BAD_RESPONSE');
      const items = data.list;
      for (const item of items) {
        if (!isRecord(item)) throw new AdPlatformError('transient', 'BAD_RESPONSE');
        const row = rowOf(item, level, advertiserId);
        if (row === null) throw new AdPlatformError('transient', 'BAD_RESPONSE');
        out.push(row);
      }
      const pageInfo = objectOf(data.page_info);
      const totalPage = typeof pageInfo.total_page === 'number' && Number.isSafeInteger(pageInfo.total_page) ? pageInfo.total_page : 1;
      if (items.length === 0 || page >= totalPage) return out;
      if (page === MAX_REPORT_PAGES) throw new AdPlatformError('unknown', 'TOO_MANY_PAGES');
    }
    throw new AdPlatformError('unknown', 'TOO_MANY_PAGES');
  }

  async campaignNames(accessToken: string, advertiserId: string, campaignIds: readonly string[]): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    const unique = [...new Set(campaignIds.filter((id) => CAMPAIGN_ID.test(id)))];
    for (let i = 0; i < unique.length && names.size < MAX_CAMPAIGNS_MAPPED; i += CAMPAIGN_BATCH) {
      const batch = unique.slice(i, i + CAMPAIGN_BATCH);
      for (let page = 1; page <= MAX_CAMPAIGN_PAGES && names.size < MAX_CAMPAIGNS_MAPPED; page++) {
        const params = new URLSearchParams({
          advertiser_id: advertiserId,
          fields: CAMPAIGN_FIELDS,
          filtering: JSON.stringify({ campaign_ids: batch, primary_status: 'STATUS_ALL' }),
          page: String(page),
          page_size: String(CAMPAIGN_PAGE_SIZE),
        });
        const response = await this.fetch(`https://business-api.tiktok.com/open_api/${this.version}/campaign/get/?${params.toString()}`, {
          method: 'GET',
          headers: { 'Access-Token': accessToken, accept: 'application/json' },
        });
        const body = await readTikTokJson(response);
        const data = objectOf(body.data);
        if (!Array.isArray(data.list)) throw new AdPlatformError('transient', 'BAD_RESPONSE');
        const items = data.list;
        for (const item of items) {
          if (!isRecord(item)) throw new AdPlatformError('transient', 'BAD_RESPONSE');
          const idRaw = item.campaign_id;
          const idText = typeof idRaw === 'string' ? idRaw.trim() : typeof idRaw === 'number' && Number.isSafeInteger(idRaw) ? String(idRaw) : '';
          if (!CAMPAIGN_ID.test(idText)) continue;
          if (typeof item.campaign_name === 'string' && item.campaign_name.trim()) {
            names.set(idText, item.campaign_name.trim().slice(0, 300));
          }
          if (names.size >= MAX_CAMPAIGNS_MAPPED) break;
        }
        const pageInfo = objectOf(data.page_info);
        const totalPage = typeof pageInfo.total_page === 'number' && Number.isSafeInteger(pageInfo.total_page) ? pageInfo.total_page : 1;
        if (items.length === 0 || page >= totalPage) break;
      }
    }
    return names;
  }
}

export class TikTokAdsPlatform implements AdPlatform {
  readonly id = TIKTOK_ADS_PROVIDER;
  readonly hosts = TIKTOK_ADS_HOSTS;
  readonly capabilities = TIKTOK_CAPABILITIES;
  private readonly reader: TikTokAdsReader;
  private readonly now: () => Date;

  constructor(options: TikTokAdsPlatformOptions = {}) {
    this.reader = new TikTokAdsReader(options.fetch, options.version);
    this.now = options.now ?? (() => new Date());
  }

  async accounts(secret: string, externalAccountId?: string): Promise<AdPlatformAccount[]> {
    const { accessToken } = parseSecret(secret);
    if (externalAccountId === undefined || !TIKTOK_ADVERTISER_ID.test(externalAccountId)) {
      throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
    }
    try {
      const info = await this.reader.advertiserInfo(accessToken, [externalAccountId]);
      const out: AdPlatformAccount[] = [];
      for (const item of info) {
        if (item.currency === null || item.timeZone === null) continue;
        out.push({
          externalAccountId: item.externalAccountId,
          displayName: item.displayName,
          currency: item.currency,
          timeZone: item.timeZone,
        });
      }
      return out;
    } catch (error) {
      throw tiktokAdsError(error, this.now);
    }
  }

  async readDaily(secret: string, externalAccountId: string, range: { from: string; to: string }): Promise<AdDailyRow[]> {
    const { accessToken } = parseSecret(secret);
    if (!TIKTOK_ADVERTISER_ID.test(externalAccountId) || !isValidDay(range.from) || !isValidDay(range.to) || range.from > range.to) {
      throw new AdPlatformError('bad_request', 'BAD_RANGE');
    }
    try {
      const accountRows: AdDailyRow[] = [];
      const campaignRows: AdDailyRow[] = [];
      for (const slice of tiktokChunkDateRange(range.from, range.to)) {
        accountRows.push(...(await this.reader.reportIntegrated(accessToken, externalAccountId, slice, 'account')));
        campaignRows.push(...(await this.reader.reportIntegrated(accessToken, externalAccountId, slice, 'campaign')));
      }
      if (campaignRows.length > 0) {
        const names = await this.reader.campaignNames(
          accessToken,
          externalAccountId,
          campaignRows.map((r) => r.externalObjectId),
        );
        for (const row of campaignRows) {
          row.objectName = names.get(row.externalObjectId) ?? '';
        }
      }
      return [...accountRows, ...campaignRows];
    } catch (error) {
      throw tiktokAdsError(error, this.now);
    }
  }
}

function connectorError(error: unknown, codeStep = false): ConnectorError {
  if (error instanceof ConnectorError) return error;
  if (error instanceof AdPlatformError) {
    if (error.kind === 'permission') return new ConnectorError('denied', 'TikTok refused the request', error.code);
    return new ConnectorError('provider', 'TikTok could not be read', error.code ?? error.kind);
  }
  if (error instanceof TikTokAdsHttpError) {
    const code = error.apiCode !== undefined ? String(error.apiCode) : String(error.status);
    if (codeStep && (error.apiCode === 40102 || error.apiCode === 40104 || error.apiCode === 40105 || error.apiCode === 40110)) {
      return new ConnectorError('invalid_grant', 'TikTok refused the authorization code', code);
    }
    if (error.apiCode === 40001 || error.apiCode === 40002 || error.status === 403 || error.apiCode === 40100 || error.apiCode === 51021 || error.status === 429) {
      return new ConnectorError('denied', 'TikTok refused the request', code);
    }
    return new ConnectorError('provider', 'TikTok refused the request', code);
  }
  return new ConnectorError('provider', 'TikTok could not be reached');
}

// Check granted scopes when TikTok returns string scope names: refuse any scope outside the read-only set.
function verifyReadOnlyScopes(rawScope: unknown): string[] {
  if (!Array.isArray(rawScope)) return [...TIKTOK_ADS_SCOPES];
  const stringScopes = rawScope.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '').map((entry) => entry.trim());
  if (stringScopes.length === 0) return [...TIKTOK_ADS_SCOPES];
  const nonReadOnly = stringScopes.filter((scope) => !READ_ONLY_SCOPE_NAMES.has(scope.toLowerCase()));
  if (nonReadOnly.length > 0) {
    throw new ConnectorError('denied', 'TikTok granted non-read-only scopes', 'WRITE_PERMISSION_GRANTED');
  }
  return [...TIKTOK_ADS_SCOPES];
}

export class TikTokAdsConnector implements OAuthConnector {
  readonly provider = TIKTOK_ADS_PROVIDER;
  readonly pkce = false;
  private readonly app: TikTokAdsAppConfig;
  private readonly fetch: Fetch;
  private readonly version: string;
  private readonly reader: TikTokAdsReader;

  constructor(app: TikTokAdsAppConfig, options: { fetch?: Fetch; version?: string } = {}) {
    if (!APP_ID.test(app.appId)) throw new Error('invalid TikTok Ads app id');
    if (!app.appSecret) throw new Error('missing TikTok Ads app secret');
    const version = options.version ?? TIKTOK_ADS_API_VERSION;
    if (!API_VERSION.test(version)) throw new Error('invalid TikTok Ads API version');
    this.app = app;
    this.version = version;
    this.fetch = tiktokHostsOnly(options.fetch);
    this.reader = new TikTokAdsReader(options.fetch, version);
  }

  authorizeUrl(input: AuthorizeInput): string {
    const url = new URL('https://business-api.tiktok.com/portal/auth');
    url.searchParams.set('app_id', this.app.appId);
    url.searchParams.set('state', input.state);
    url.searchParams.set('redirect_uri', input.redirectUri);
    return url.toString();
  }

  async exchange(input: ExchangeInput): Promise<ConnectedAccount[]> {
    const body = await this.fetch(`https://business-api.tiktok.com/open_api/${this.version}/oauth2/access_token/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ app_id: this.app.appId, secret: this.app.appSecret, auth_code: input.code }),
    })
      .then((res) => readTikTokJson(res))
      .catch((error: unknown) => {
        throw connectorError(error, true);
      });
    const data = objectOf(body.data);
    const accessToken = typeof data.access_token === 'string' && data.access_token ? data.access_token : null;
    if (!accessToken) throw new ConnectorError('provider', 'TikTok answered without an access token');
    const scopes = verifyReadOnlyScopes(data.scope);
    const rawIds = Array.isArray(data.advertiser_ids) ? data.advertiser_ids : [];
    const advertiserIds: string[] = [];
    const seen = new Set<string>();
    for (const rawId of rawIds) {
      const id = advertiserIdOf(rawId);
      if (id && !seen.has(id)) {
        seen.add(id);
        advertiserIds.push(id);
        if (advertiserIds.length >= MAX_ACCOUNTS) break;
      }
    }
    if (advertiserIds.length === 0) return [];
    const accounts = await this.reader.advertiserInfo(accessToken, advertiserIds).catch((error: unknown) => {
      throw connectorError(error);
    });
    const secret = JSON.stringify({ accessToken } satisfies TikTokAdsSecret);
    return accounts
      .filter((a) => a.currency !== null && a.timeZone !== null)
      .map((a) => ({
        provider: TIKTOK_ADS_PROVIDER,
        externalAccountId: a.externalAccountId,
        displayName: a.displayName,
        scopes: [...scopes],
        expiresAt: null,
        secret,
      }));
  }
}
