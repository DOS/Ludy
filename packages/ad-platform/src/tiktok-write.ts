// SPDX-License-Identifier: AGPL-3.0-only
// TikTok Ads Marketing API v1.3 writer (ADR-0043 amendment #8074, issue #8084, slice W6b).
// Works strictly with the sealed token of a write connection (`tiktokwrite_ads`), pinned to `business-api.tiktok.com`
// over HTTPS (`tiktokHostsOnly`). Every created campaign, ad group, and ad sets `operation_status: 'DISABLE'` last
// so no caller input can turn delivery on. Nothing in this file turns on delivery; switching on lives exclusively in
// `tiktok-activate.ts`. Money conversions use `Decimal` (precision 40), never JS float math.
import { createHash } from 'node:crypto';
import { Decimal } from 'decimal.js';
import type { Fetch } from '@ludy/channel';
import { allowlistedFetch } from '@ludy/channel';
import { AdPlatformError } from './index.ts';
import { TIKTOK_ADS_API_VERSION, TIKTOK_ADS_HOSTS, TIKTOK_ADVERTISER_ID, tiktokHostsOnly } from './tiktok.ts';
import { TIKTOK_WRITE_PROVIDER, TIKTOK_WRITE_SCOPES } from './tiktok-write-connector.ts';
import {
  adMediaKind,
  adMediaMaxBytes,
  normalizeAdMediaMime,
  type AdCreateAd,
  type AdCreateAdSet,
  type AdCreateCampaign,
  type AdCreateCreative,
  type AdCreativeMedia,
  type AdFoundObject,
  type AdObjectLevel,
  type AdTargeting,
  type AdTargetingQuery,
  type AdTargetingResolution,
  type AdWriter,
  type AdWriterAccount,
  type AdWriterCallToAction,
  type AdWriterCapabilities,
  type AdWriterRevocation,
  type AdWriterVerification,
} from './writer.ts';

const D = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });
const API_VERSION = /^v\d{1,3}(\.\d{1,2})?$/;
const OBJECT_ID = /^\d{1,32}$/;
const CREATIVE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const TAG = /^ludy:[0-9a-f]{10}$/;
const MEDIA_NAME = /^[A-Za-z0-9._-]{1,128}$/;
const MEDIA_ASSET_ID = /^[A-Za-z0-9._:/-]{1,128}$/;
const COUNTRY_CODE = /^[A-Z]{2}$/;
const ISO_OFFSET_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(Z|([+-])(\d{2}):?(\d{2}))$/;
const RATE_LIMITED_DELAY_MS = 10 * 60_000;
const MEDIA_UPLOAD_TIMEOUT_MS = 60_000;

const TIKTOK_CURRENCY_PLACES: Readonly<Record<string, 0 | 2>> = {
  VND: 0,
  JPY: 0,
  KRW: 0,
  IDR: 0,
  USD: 2,
  EUR: 2,
  GBP: 2,
  AUD: 2,
  CAD: 2,
  SGD: 2,
  THB: 2,
  MYR: 2,
  PHP: 2,
  HKD: 2,
  TWD: 2,
};

export const TIKTOK_BUDGET_CURRENCIES: readonly string[] = Object.freeze(Object.keys(TIKTOK_CURRENCY_PLACES));

const TIKTOK_OBJECTIVES = {
  traffic: { objectiveType: 'TRAFFIC', optimizationGoal: 'CLICK', billingEvent: 'CPC' },
} as const;

const TIKTOK_CALLS_TO_ACTION: Readonly<Record<AdWriterCallToAction, string>> = {
  learn_more: 'LEARN_MORE',
  shop_now: 'SHOP_NOW',
  sign_up: 'SIGN_UP',
  contact_us: 'CONTACT_US',
  send_message: 'CONTACT_US',
  no_button: 'LEARN_MORE',
};

const AGE_BUCKETS: ReadonlyArray<{ min: number; max: number; code: string }> = [
  { min: 13, max: 17, code: 'AGE_13_17' },
  { min: 18, max: 24, code: 'AGE_18_24' },
  { min: 25, max: 34, code: 'AGE_25_34' },
  { min: 35, max: 44, code: 'AGE_35_44' },
  { min: 45, max: 54, code: 'AGE_45_54' },
  { min: 55, max: 120, code: 'AGE_55_100' },
];

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);
const objectOf = (value: unknown): Json => (isRecord(value) ? value : {});

export interface TikTokAdWriterOptions {
  appId?: string;
  appSecret?: string;
  version?: string;
  fetch?: Fetch;
  now?: () => Date;
}

interface HydratedCreativeSpec {
  adFormat: 'SINGLE_IMAGE' | 'SINGLE_VIDEO';
  adText: string;
  landingPageUrl: string;
  callToAction: string;
  imageIds: string[] | undefined;
  videoId: string | undefined;
}

class TikTokWriteApiError extends Error {
  readonly status: number;
  readonly apiCode: number | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(status: number, apiCode: number | undefined, retryAfterMs: number | undefined) {
    super(`TikTok answered ${status}`);
    this.name = 'TikTokWriteApiError';
    this.status = status;
    this.apiCode = apiCode;
    this.retryAfterMs = retryAfterMs;
  }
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

function mapTikTokError(error: unknown, now: () => Date): AdPlatformError {
  if (error instanceof AdPlatformError) return error;
  if (error instanceof TikTokWriteApiError) {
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

async function readTikTokJson(response: Response): Promise<Json> {
  const json = (await response.json().catch(() => null)) as unknown;
  const retryAfterMs = parseRetryAfterMs(response);
  const body = isRecord(json) ? json : null;
  const apiCode = typeof body?.code === 'number' && Number.isSafeInteger(body.code) ? body.code : undefined;
  if (!response.ok) throw new TikTokWriteApiError(response.status, apiCode, retryAfterMs);
  if (!body || apiCode === undefined) throw new AdPlatformError('transient', 'BAD_RESPONSE');
  if (apiCode !== 0) throw new TikTokWriteApiError(response.status, apiCode, retryAfterMs);
  return body;
}

// Wraps an ArrayBuffer-backed Uint8Array view directly in a Blob without copying (important for up-to-200 MB videos),
// falling back to a copy only when the underlying buffer is a SharedArrayBuffer.
function mediaBlob(bytes: Uint8Array, type: string): Blob {
  const part: Uint8Array<ArrayBuffer> = bytes.buffer instanceof ArrayBuffer ? (bytes as Uint8Array<ArrayBuffer>) : new Uint8Array(bytes);
  return new Blob([part], { type });
}

function tiktokUploadHostsOnly(fetchImpl?: Fetch): Fetch {
  const guarded = allowlistedFetch(TIKTOK_ADS_HOSTS, fetchImpl, MEDIA_UPLOAD_TIMEOUT_MS);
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

// Every write secret sealed by TikTokWriteConnector carries both `accessToken` and the bound `advertiserId`.
function parseSecret(secret: string): { accessToken: string; advertiserId: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(secret);
  } catch {
    throw new AdPlatformError('unknown', 'BAD_SECRET');
  }
  const obj = isRecord(parsed) ? parsed : null;
  const accessToken = obj?.accessToken;
  const advertiserId = obj?.advertiserId;
  if (typeof accessToken !== 'string' || accessToken === '' || typeof advertiserId !== 'string' || !TIKTOK_ADVERTISER_ID.test(advertiserId)) {
    throw new AdPlatformError('unknown', 'BAD_SECRET');
  }
  return { accessToken, advertiserId };
}

function resolveAccountId(secretAdvId: string, externalAccountId: string): string {
  if (!TIKTOK_ADVERTISER_ID.test(externalAccountId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
  if (secretAdvId !== externalAccountId) throw new AdPlatformError('permission', 'ACCOUNT_MISMATCH');
  return externalAccountId;
}

// Formats a positive decimal budget string strictly via Decimal (precision 40) in major currency units for TikTok v1.3.
// Zero-decimal currencies (VND, JPY, KRW, IDR) refuse non-zero fractions instead of rounding.
// [U] Sent as a validated canonical Decimal string so money never passes through IEEE-754 floats; live check confirms wire representation.
export function tiktokBudgetAmount(amount: string, currency: string): string {
  const places = Object.hasOwn(TIKTOK_CURRENCY_PLACES, currency) ? TIKTOK_CURRENCY_PLACES[currency] : undefined;
  if (places === undefined) throw new AdPlatformError('bad_request', 'CURRENCY_UNSUPPORTED');
  if (!/^\d{1,13}(?:\.\d{1,2})?$/.test(amount)) throw new AdPlatformError('bad_request', 'BUDGET_INVALID');
  const dec = new D(amount);
  if (!dec.greaterThan(0)) throw new AdPlatformError('bad_request', 'BUDGET_INVALID');
  if (places === 0 && !dec.isInteger()) throw new AdPlatformError('bad_request', 'BUDGET_FRACTION');
  return places === 0 ? dec.toFixed(0) : dec.toFixed(2);
}

// Parses a TikTok ad group budget back into a canonical decimal string using Decimal (never float arithmetic).
export function fromTikTokBudgetAmount(raw: unknown, currency: string): string {
  const places = Object.hasOwn(TIKTOK_CURRENCY_PLACES, currency) ? TIKTOK_CURRENCY_PLACES[currency] : undefined;
  if (places === undefined) throw new AdPlatformError('bad_request', 'CURRENCY_UNSUPPORTED');
  const text =
    typeof raw === 'string'
      ? raw.trim()
      : typeof raw === 'number' && Number.isFinite(raw)
        ? String(raw)
        : '';
  if (!/^\d{1,16}(?:\.\d{1,6})?$/.test(text)) throw new AdPlatformError('unknown', 'BUDGET_UNREADABLE');
  const dec = new D(text);
  if (!dec.greaterThan(0)) throw new AdPlatformError('unknown', 'BUDGET_UNREADABLE');
  if (places === 0) return dec.toFixed(0, D.ROUND_HALF_UP);
  return dec.toFixed(2, D.ROUND_HALF_UP).replace(/\.?0+$/, '');
}

// Converts an ISO 8601 timestamp with offset into TikTok Marketing API v1.3 UTC format (`YYYY-MM-DD HH:MM:SS`),
// rejecting impossible calendar dates (such as Feb 30) and invalid clock or offset ranges.
export function toTikTokUtcTime(iso: string): string {
  const match = ISO_OFFSET_TIME.exec(iso);
  if (!match) throw new AdPlatformError('bad_request', 'TIME_INVALID');
  const yearStr = match[1] as string;
  const monthStr = match[2] as string;
  const dayStr = match[3] as string;
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetToken = match[7] as string;
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new AdPlatformError('bad_request', 'TIME_INVALID');
  }
  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (!calendarCheck.toISOString().startsWith(`${yearStr}-${monthStr}-${dayStr}`)) {
    throw new AdPlatformError('bad_request', 'TIME_INVALID');
  }
  if (offsetToken !== 'Z') {
    const offHour = Number(match[9]);
    const offMin = Number(match[10]);
    if (offHour > 23 || offMin > 59) throw new AdPlatformError('bad_request', 'TIME_INVALID');
  }
  const normalized = /[+-]\d{4}$/.test(iso) ? `${iso.slice(0, -2)}:${iso.slice(-2)}` : iso;
  const ms = Date.parse(normalized);
  if (Number.isNaN(ms)) throw new AdPlatformError('bad_request', 'TIME_INVALID');
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

function ageGroupsOf(ageMin: number, ageMax: number): string[] {
  const groups = AGE_BUCKETS.filter((b) => b.max >= ageMin && b.min <= ageMax).map((b) => b.code);
  return groups.length > 0 ? groups : ['AGE_18_24', 'AGE_25_34', 'AGE_35_44', 'AGE_45_54', 'AGE_55_100'];
}

function genderOf(gender: AdTargeting['gender']): string {
  if (gender === 'male') return 'GENDER_MALE';
  if (gender === 'female') return 'GENDER_FEMALE';
  return 'GENDER_UNLIMITED';
}

function idTextOf(value: unknown, pattern: RegExp = OBJECT_ID): string | null {
  const text =
    typeof value === 'string'
      ? value.trim()
      : typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
        ? String(value)
        : '';
  return pattern.test(text) ? text : null;
}

function parseCreativeSpec(raw: Json): HydratedCreativeSpec {
  const adText = typeof raw.ad_text === 'string' ? raw.ad_text.trim() : '';
  const landingRaw = typeof raw.landing_page_url === 'string' ? raw.landing_page_url.trim() : '';
  const callToAction = typeof raw.call_to_action === 'string' ? raw.call_to_action.trim() : '';
  let link: URL;
  try {
    link = new URL(landingRaw);
  } catch {
    throw new AdPlatformError('unknown', 'CREATIVE_INCOMPLETE');
  }
  if (!adText || !callToAction || link.protocol !== 'https:') {
    throw new AdPlatformError('unknown', 'CREATIVE_INCOMPLETE');
  }
  const rawVideoId = typeof raw.video_id === 'string' && MEDIA_ASSET_ID.test(raw.video_id) ? raw.video_id : undefined;
  const rawImageIds = Array.isArray(raw.image_ids)
    ? raw.image_ids.filter((id): id is string => typeof id === 'string' && MEDIA_ASSET_ID.test(id))
    : typeof raw.image_id === 'string' && MEDIA_ASSET_ID.test(raw.image_id)
      ? [raw.image_id]
      : [];
  const imageIds = rawImageIds.length > 0 ? rawImageIds : undefined;
  const adFormat = raw.ad_format === 'SINGLE_VIDEO' || rawVideoId !== undefined ? 'SINGLE_VIDEO' : 'SINGLE_IMAGE';
  return {
    adFormat,
    adText,
    landingPageUrl: link.toString(),
    callToAction,
    imageIds,
    videoId: rawVideoId,
  };
}

export class TikTokAdWriter implements AdWriter {
  readonly provider = TIKTOK_WRITE_PROVIDER;
  readonly capabilities: AdWriterCapabilities = Object.freeze({
    objectives: Object.freeze(Object.keys(TIKTOK_OBJECTIVES)) as AdWriterCapabilities['objectives'],
    currencies: TIKTOK_BUDGET_CURRENCIES,
    media: true,
  });

  private readonly fetch: Fetch;
  private readonly uploadFetch: Fetch;
  private readonly version: string;
  private readonly appId: string | undefined;
  private readonly appSecret: string | undefined;
  private readonly now: () => Date;

  constructor(options: TikTokAdWriterOptions = {}) {
    const version = options.version ?? TIKTOK_ADS_API_VERSION;
    if (!API_VERSION.test(version)) throw new Error('invalid TikTok Ads API version');
    this.version = version;
    this.appId = options.appId;
    this.appSecret = options.appSecret;
    this.fetch = tiktokHostsOnly(options.fetch);
    this.uploadFetch = tiktokUploadHostsOnly(options.fetch);
    this.now = options.now ?? (() => new Date());
  }

  private url(path: string, params?: URLSearchParams): string {
    const base = `https://business-api.tiktok.com/open_api/${this.version}/${path}`;
    return params ? `${base}?${params.toString()}` : base;
  }

  private async getJson(accessToken: string, path: string, params: URLSearchParams): Promise<Json> {
    try {
      const response = await this.fetch(this.url(path, params), {
        method: 'GET',
        headers: { 'Access-Token': accessToken, accept: 'application/json' },
      });
      return await readTikTokJson(response);
    } catch (error) {
      throw mapTikTokError(error, this.now);
    }
  }

  private async postJson(accessToken: string, path: string, payload: Json): Promise<Json> {
    try {
      const response = await this.fetch(this.url(path), {
        method: 'POST',
        headers: { 'Access-Token': accessToken, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(payload),
      });
      return await readTikTokJson(response);
    } catch (error) {
      throw mapTikTokError(error, this.now);
    }
  }

  // Single create site for deliverable objects: sets `operation_status: 'DISABLE'` last so no input can override it.
  private async createPaused(accessToken: string, path: string, fields: Json): Promise<Json> {
    return this.postJson(accessToken, path, { ...fields, operation_status: 'DISABLE' });
  }

  private async fetchRegions(accessToken: string, advertiserId: string): Promise<Json[]> {
    const params = new URLSearchParams({
      advertiser_id: advertiserId,
      objective_type: 'TRAFFIC',
      placements: JSON.stringify(['PLACEMENT_TIKTOK']),
    });
    const body = await this.getJson(accessToken, 'tool/region/', params);
    const list = objectOf(body.data).region_info;
    return Array.isArray(list) ? list.filter(isRecord) : [];
  }

  async verify(secret: string, account: { externalAccountId: string; currency?: string }): Promise<AdWriterVerification> {
    const parsed = parseSecret(secret);
    const advertiserId = resolveAccountId(parsed.advertiserId, account.externalAccountId);
    const params = new URLSearchParams({
      advertiser_ids: JSON.stringify([advertiserId]),
      fields: JSON.stringify(['advertiser_id', 'name', 'currency', 'timezone', 'display_timezone', 'status']),
    });
    const body = await this.getJson(parsed.accessToken, 'advertiser/info/', params);
    const list = objectOf(body.data).list;
    if (!Array.isArray(list)) throw new AdPlatformError('transient', 'BAD_RESPONSE');
    const row = list.find((item) => isRecord(item) && idTextOf(item.advertiser_id, TIKTOK_ADVERTISER_ID) === advertiserId);
    if (!row || !isRecord(row)) return { canRunAds: false, scopes: [] };
    const status = typeof row.status === 'string' ? row.status.trim().toUpperCase() : '';
    const blocked =
      status !== '' &&
      (status.endsWith('_DISABLE') || status.endsWith('_FAIL') || status.endsWith('_LIMIT') || status.includes('PENDING') || status.includes('UNAUDITED'));
    if (blocked) return { canRunAds: false, scopes: [...TIKTOK_WRITE_SCOPES] };
    if (account.currency !== undefined) {
      const remoteCurrency = typeof row.currency === 'string' ? row.currency.trim() : '';
      if (account.currency.trim() === '' || remoteCurrency === '') throw new AdPlatformError('bad_request', 'CURRENCY_UNKNOWN');
      if (remoteCurrency !== account.currency) throw new AdPlatformError('bad_request', 'CURRENCY_MISMATCH');
    }
    return { canRunAds: true, scopes: [...TIKTOK_WRITE_SCOPES] };
  }

  async revokeToken(secret: string): Promise<AdWriterRevocation> {
    const { accessToken } = parseSecret(secret);
    if (!this.appId || !this.appSecret) throw new AdPlatformError('bad_request', 'APP_CREDENTIALS_MISSING');
    try {
      const response = await this.fetch(this.url('oauth2/revoke_token/'), {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ app_id: this.appId, secret: this.appSecret, access_token: accessToken }),
      });
      await readTikTokJson(response);
      return { how: 'revoked' };
    } catch (error) {
      if (error instanceof TikTokWriteApiError && error.apiCode === 40105) {
        return { how: 'already_invalid' };
      }
      throw mapTikTokError(error, this.now);
    }
  }

  async resolveTargeting(secret: string, query: AdTargetingQuery): Promise<AdTargetingResolution> {
    const parsed = parseSecret(secret);
    const same = (a: unknown, b: string) => typeof a === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase();
    const regions: Array<{ country: string; name: string; key: string }> = [];
    const interests: Array<{ name: string; id: string }> = [];
    const unknown: string[] = [];

    if (query.regions.length > 0) {
      const entries = await this.fetchRegions(parsed.accessToken, parsed.advertiserId);
      for (const region of query.regions) {
        const keys = new Set(
          entries
            .filter((entry) => {
              const level = typeof entry.level === 'string' ? entry.level.trim().toUpperCase() : '';
              // Exclude COUNTRY rows so sub-country region names never collide with country-level records.
              if (level === 'COUNTRY') return false;
              const country = typeof entry.country_code === 'string' ? entry.country_code.trim().toUpperCase() : '';
              return country === region.country.toUpperCase() && same(entry.name, region.name);
            })
            .map((entry) => idTextOf(entry.location_id))
            .filter((id): id is string => id !== null),
        );
        if (keys.size === 1) regions.push({ country: region.country, name: region.name, key: [...keys][0] as string });
        else unknown.push(`${region.name} (${region.country})`);
      }
    }

    for (const name of query.interests) {
      const params = new URLSearchParams({
        advertiser_id: parsed.advertiserId,
        keyword: name,
        limit: '10',
      });
      const body = await this.getJson(parsed.accessToken, 'tool/interest_keyword/recommend/', params);
      const list = objectOf(body.data).recommended_keywords;
      const entries = Array.isArray(list) ? list.filter(isRecord) : [];
      const ids = new Set(
        entries
          .filter((entry) => same(entry.keyword ?? entry.name, name))
          .map((entry) => idTextOf(entry.keyword_id ?? entry.id))
          .filter((id): id is string => id !== null),
      );
      if (ids.size === 1) interests.push({ name, id: [...ids][0] as string });
      else unknown.push(name);
    }

    return { regions, interests, unknown };
  }

  async createCampaign(secret: string, account: AdWriterAccount, input: AdCreateCampaign): Promise<{ id: string }> {
    const parsed = parseSecret(secret);
    const advertiserId = resolveAccountId(parsed.advertiserId, account.externalAccountId);
    const objective = Object.hasOwn(TIKTOK_OBJECTIVES, input.objective) ? TIKTOK_OBJECTIVES[input.objective as keyof typeof TIKTOK_OBJECTIVES] : undefined;
    if (!objective) throw new AdPlatformError('bad_request', 'OBJECTIVE_UNSUPPORTED');
    const body = await this.createPaused(parsed.accessToken, 'campaign/create/', {
      advertiser_id: advertiserId,
      campaign_name: input.name,
      objective_type: objective.objectiveType,
      budget_mode: 'BUDGET_MODE_INFINITE',
    });
    const id = idTextOf(objectOf(body.data).campaign_id);
    if (!id) throw new AdPlatformError('unknown', 'NO_ID');
    return { id };
  }

  async createAdSet(secret: string, account: AdWriterAccount, input: AdCreateAdSet): Promise<{ id: string }> {
    const parsed = parseSecret(secret);
    const advertiserId = resolveAccountId(parsed.advertiserId, account.externalAccountId);
    const objective = Object.hasOwn(TIKTOK_OBJECTIVES, input.objective) ? TIKTOK_OBJECTIVES[input.objective as keyof typeof TIKTOK_OBJECTIVES] : undefined;
    if (!objective) throw new AdPlatformError('bad_request', 'OBJECTIVE_UNSUPPORTED');
    if (!OBJECT_ID.test(input.campaignId)) throw new AdPlatformError('bad_request', 'BAD_CAMPAIGN');
    const budget = tiktokBudgetAmount(input.dailyBudget, account.currency);
    const scheduleStartTime = toTikTokUtcTime(input.startTime);
    const scheduleEndTime = toTikTokUtcTime(input.endTime);
    if (scheduleStartTime >= scheduleEndTime) throw new AdPlatformError('bad_request', 'TIME_INVALID');

    const regionKeys: string[] = [];
    for (const region of input.targeting.regions) {
      if (!OBJECT_ID.test(region.key)) throw new AdPlatformError('bad_request', 'BAD_TARGETING_REGION');
      regionKeys.push(region.key);
    }

    const countryIds: string[] = [];
    if (input.targeting.countries.length > 0) {
      const normalizedCountries = input.targeting.countries.map((c) => c.trim().toUpperCase());
      for (const code of normalizedCountries) {
        if (!COUNTRY_CODE.test(code)) throw new AdPlatformError('bad_request', 'TARGETING_COUNTRY_UNKNOWN');
      }
      const entries = await this.fetchRegions(parsed.accessToken, advertiserId);
      for (const code of normalizedCountries) {
        const matched = new Set(
          entries
            .filter((entry) => {
              const level = typeof entry.level === 'string' ? entry.level.trim().toUpperCase() : '';
              const cc = typeof entry.country_code === 'string' ? entry.country_code.trim().toUpperCase() : '';
              return level === 'COUNTRY' && cc === code;
            })
            .map((entry) => idTextOf(entry.location_id))
            .filter((id): id is string => id !== null),
        );
        if (matched.size !== 1) throw new AdPlatformError('bad_request', 'TARGETING_COUNTRY_UNKNOWN');
        countryIds.push([...matched][0] as string);
      }
    }

    const locationIds = [...new Set([...countryIds, ...regionKeys])];
    if (locationIds.length === 0) throw new AdPlatformError('bad_request', 'TARGETING_REQUIRED');

    const payload: Json = {
      advertiser_id: advertiserId,
      campaign_id: input.campaignId,
      adgroup_name: input.name,
      promotion_type: 'WEBSITE',
      placement_type: 'PLACEMENT_TYPE_NORMAL',
      placements: ['PLACEMENT_TIKTOK'],
      budget_mode: 'BUDGET_MODE_DAY',
      budget,
      schedule_type: 'SCHEDULE_START_END',
      schedule_start_time: scheduleStartTime,
      schedule_end_time: scheduleEndTime,
      optimization_goal: objective.optimizationGoal,
      billing_event: objective.billingEvent,
      bid_type: 'BID_TYPE_NO_BID',
      location_ids: locationIds,
      gender: genderOf(input.targeting.gender),
      age_groups: ageGroupsOf(input.targeting.ageMin, input.targeting.ageMax),
    };
    if (input.targeting.interests.length > 0) {
      payload.interest_keyword_ids = input.targeting.interests.map((i) => i.id);
    }
    const body = await this.createPaused(parsed.accessToken, 'adgroup/create/', payload);
    const id = idTextOf(objectOf(body.data).adgroup_id);
    if (!id) throw new AdPlatformError('unknown', 'NO_ID');
    return { id };
  }

  // Uploads an image or video asset to TikTok Ads using zero-copy Uint8Array<ArrayBuffer> Blob wrapping, reconciling
  // by deterministic `media.name` (`adMediaAssetName`) before uploading so retries do not duplicate uploads.
  private async uploadMedia(accessToken: string, advertiserId: string, media: AdCreativeMedia): Promise<{ kind: 'image'; imageId: string } | { kind: 'video'; videoId: string }> {
    if (!MEDIA_NAME.test(media.name)) throw new AdPlatformError('bad_request', 'BAD_MEDIA_NAME');
    const kind = adMediaKind(media.contentType);
    if (!kind) throw new AdPlatformError('bad_request', 'MEDIA_UNSUPPORTED_MIME');
    if (media.bytes.byteLength === 0) throw new AdPlatformError('bad_request', 'MEDIA_EMPTY');
    if (media.bytes.byteLength > adMediaMaxBytes(kind)) throw new AdPlatformError('bad_request', 'MEDIA_TOO_LARGE');
    const mime = normalizeAdMediaMime(media.contentType);
    const signature = createHash('md5').update(media.bytes).digest('hex');

    if (kind === 'image') {
      const searchParams = new URLSearchParams({
        advertiser_id: advertiserId,
        filtering: JSON.stringify({ file_name: media.name }),
        page: '1',
        page_size: '50',
      });
      const existing = await this.getJson(accessToken, 'file/image/ad/search/', searchParams);
      const list = objectOf(existing.data).list;
      if (Array.isArray(list)) {
        for (const item of list) {
          if (!isRecord(item)) continue;
          const id = typeof item.image_id === 'string' && MEDIA_ASSET_ID.test(item.image_id) ? item.image_id : null;
          if (item.file_name === media.name && id) return { kind: 'image', imageId: id };
        }
      }
      const form = new FormData();
      form.set('advertiser_id', advertiserId);
      form.set('upload_type', 'UPLOAD_BY_FILE');
      form.set('file_name', media.name);
      form.set('image_signature', signature);
      form.set('image_file', mediaBlob(media.bytes, mime), media.name);
      try {
        const response = await this.uploadFetch(this.url('file/image/ad/upload/'), {
          method: 'POST',
          headers: { 'Access-Token': accessToken, accept: 'application/json' },
          body: form,
        });
        const uploaded = await readTikTokJson(response);
        const imageId = objectOf(uploaded.data).image_id;
        if (typeof imageId !== 'string' || !MEDIA_ASSET_ID.test(imageId)) throw new AdPlatformError('unknown', 'NO_IMAGE_ID');
        return { kind: 'image', imageId };
      } catch (error) {
        if (error instanceof AdPlatformError) throw error;
        throw mapTikTokError(error, this.now);
      }
    }

    const searchParams = new URLSearchParams({
      advertiser_id: advertiserId,
      filtering: JSON.stringify({ file_name: media.name }),
      page: '1',
      page_size: '50',
    });
    const existing = await this.getJson(accessToken, 'file/video/ad/search/', searchParams);
    const list = objectOf(existing.data).list;
    if (Array.isArray(list)) {
      for (const item of list) {
        if (!isRecord(item)) continue;
        const id = typeof item.video_id === 'string' && MEDIA_ASSET_ID.test(item.video_id) ? item.video_id : null;
        if (item.file_name === media.name && id) return { kind: 'video', videoId: id };
      }
    }
    const form = new FormData();
    form.set('advertiser_id', advertiserId);
    form.set('upload_type', 'UPLOAD_BY_FILE');
    form.set('file_name', media.name);
    form.set('video_signature', signature);
    form.set('video_file', mediaBlob(media.bytes, mime), media.name);
    try {
      const response = await this.uploadFetch(this.url('file/video/ad/upload/'), {
        method: 'POST',
        headers: { 'Access-Token': accessToken, accept: 'application/json' },
        body: form,
      });
      const uploaded = await readTikTokJson(response);
      // TikTok v1.3 file/video/ad/upload/ returns `data` as an array of uploaded video objects (`[{ video_id, id }]`).
      const entry = Array.isArray(uploaded.data) ? objectOf(uploaded.data[0]) : objectOf(uploaded.data);
      const videoId = entry.video_id ?? entry.id;
      if (typeof videoId !== 'string' || !MEDIA_ASSET_ID.test(videoId)) throw new AdPlatformError('unknown', 'NO_VIDEO_ID');
      return { kind: 'video', videoId };
    } catch (error) {
      if (error instanceof AdPlatformError) throw error;
      throw mapTikTokError(error, this.now);
    }
  }

  async createCreative(secret: string, account: AdWriterAccount, input: AdCreateCreative): Promise<{ id: string }> {
    const parsed = parseSecret(secret);
    const advertiserId = resolveAccountId(parsed.advertiserId, account.externalAccountId);
    let link: URL;
    try {
      link = new URL(input.linkUrl);
    } catch {
      throw new AdPlatformError('bad_request', 'BAD_LINK');
    }
    if (link.protocol !== 'https:') throw new AdPlatformError('bad_request', 'BAD_LINK');
    const headline = input.headline.trim();
    const primaryText = input.primaryText.trim();
    if (!headline || !primaryText) throw new AdPlatformError('bad_request', 'BAD_CREATIVE_COPY');
    const content: Json = {
      title: headline,
      ad_text: primaryText,
      landing_page_url: link.toString(),
      call_to_action: TIKTOK_CALLS_TO_ACTION[input.callToAction],
      ad_format: 'SINGLE_IMAGE',
    };
    if (input.media) {
      const uploaded = await this.uploadMedia(parsed.accessToken, advertiserId, input.media);
      if (uploaded.kind === 'image') {
        content.ad_format = 'SINGLE_IMAGE';
        content.image_ids = [uploaded.imageId];
      } else {
        content.ad_format = 'SINGLE_VIDEO';
        content.video_id = uploaded.videoId;
      }
    }
    const body = await this.postJson(parsed.accessToken, 'creative/portfolio/create/', {
      advertiser_id: advertiserId,
      creative_portfolio_name: input.name,
      creative_content: [content],
    });
    const id = idTextOf(objectOf(body.data).creative_portfolio_id, CREATIVE_ID);
    if (!id) throw new AdPlatformError('unknown', 'NO_ID');
    return { id };
  }

  private async readCreativeSpec(accessToken: string, advertiserId: string, creativeId: string): Promise<HydratedCreativeSpec> {
    const params = new URLSearchParams({
      advertiser_id: advertiserId,
      creative_portfolio_id: creativeId,
    });
    const body = await this.getJson(accessToken, 'creative/portfolio/get/', params);
    const data = objectOf(body.data);
    const contents = Array.isArray(data.creative_content) ? data.creative_content : [];
    const raw = isRecord(contents[0]) ? contents[0] : data;
    return parseCreativeSpec(raw);
  }

  async createAd(secret: string, account: AdWriterAccount, input: AdCreateAd): Promise<{ id: string }> {
    const parsed = parseSecret(secret);
    const advertiserId = resolveAccountId(parsed.advertiserId, account.externalAccountId);
    if (!OBJECT_ID.test(input.adSetId) || !CREATIVE_ID.test(input.creativeId)) {
      throw new AdPlatformError('bad_request', 'BAD_OBJECT');
    }
    const spec = await this.readCreativeSpec(parsed.accessToken, advertiserId, input.creativeId);
    const creativeEntry: Json = {
      ad_name: input.name,
      ad_format: spec.adFormat,
      ad_text: spec.adText,
      landing_page_url: spec.landingPageUrl,
      call_to_action: spec.callToAction,
      creative_portfolio_id: input.creativeId,
      ...(spec.imageIds ? { image_ids: spec.imageIds } : {}),
      ...(spec.videoId ? { video_id: spec.videoId } : {}),
      operation_status: 'DISABLE',
    };
    const body = await this.createPaused(parsed.accessToken, 'ad/create/', {
      advertiser_id: advertiserId,
      adgroup_id: input.adSetId,
      creatives: [creativeEntry],
    });
    const data = objectOf(body.data);
    const adIds = Array.isArray(data.ad_ids) ? data.ad_ids : [];
    const id = idTextOf(adIds[0] ?? data.ad_id);
    if (!id) throw new AdPlatformError('unknown', 'NO_ID');
    return { id };
  }

  async findByTag(secret: string, account: AdWriterAccount, level: AdObjectLevel, tag: string): Promise<AdFoundObject[]> {
    const parsed = parseSecret(secret);
    const advertiserId = resolveAccountId(parsed.advertiserId, account.externalAccountId);
    if (!TAG.test(tag)) throw new AdPlatformError('bad_request', 'BAD_TAG');
    let path: string;
    let params: URLSearchParams;
    let idField: string;
    let nameField: string;
    let idPattern: RegExp = OBJECT_ID;
    if (level === 'campaign') {
      path = 'campaign/get/';
      idField = 'campaign_id';
      nameField = 'campaign_name';
      params = new URLSearchParams({
        advertiser_id: advertiserId,
        fields: JSON.stringify([idField, nameField]),
        filtering: JSON.stringify({ campaign_name: tag, primary_status: 'STATUS_ALL' }),
        page: '1',
        page_size: '100',
      });
    } else if (level === 'ad_set') {
      path = 'adgroup/get/';
      idField = 'adgroup_id';
      nameField = 'adgroup_name';
      params = new URLSearchParams({
        advertiser_id: advertiserId,
        fields: JSON.stringify([idField, nameField]),
        filtering: JSON.stringify({ adgroup_name: tag, primary_status: 'STATUS_ALL' }),
        page: '1',
        page_size: '100',
      });
    } else if (level === 'creative') {
      path = 'creative/portfolio/list/';
      idField = 'creative_portfolio_id';
      nameField = 'creative_portfolio_name';
      idPattern = CREATIVE_ID;
      params = new URLSearchParams({
        advertiser_id: advertiserId,
        filtering: JSON.stringify({ creative_portfolio_name: tag }),
        page: '1',
        page_size: '100',
      });
    } else {
      path = 'ad/get/';
      idField = 'ad_id';
      nameField = 'ad_name';
      params = new URLSearchParams({
        advertiser_id: advertiserId,
        fields: JSON.stringify([idField, nameField]),
        filtering: JSON.stringify({ ad_name: tag, primary_status: 'STATUS_ALL' }),
        page: '1',
        page_size: '100',
      });
    }
    const body = await this.getJson(parsed.accessToken, path, params);
    const data = objectOf(body.data);
    const pageInfo = objectOf(data.page_info);
    const totalPage = typeof pageInfo.total_page === 'number' && Number.isSafeInteger(pageInfo.total_page) ? pageInfo.total_page : 1;
    if (totalPage > 1) throw new AdPlatformError('unknown', 'PAGED_ANSWER');
    const list = Array.isArray(data.list) ? data.list : [];
    const found: AdFoundObject[] = [];
    for (const item of list) {
      if (!isRecord(item)) continue;
      const id = idTextOf(item[idField], idPattern);
      const rawName = item[nameField];
      const name = typeof rawName === 'string' ? rawName : typeof item.name === 'string' ? item.name : null;
      if (id && name && name.includes(tag)) found.push({ id, name });
    }
    return found;
  }

  // Only pauses (`DISABLE`) or deletes (`DELETE`) an object; any other status is refused before sending a request.
  async setStatus(secret: string, object: { level: AdObjectLevel; id: string }, status: 'paused' | 'archived'): Promise<void> {
    const parsed = parseSecret(secret);
    if (!OBJECT_ID.test(object.id)) throw new AdPlatformError('bad_request', 'BAD_OBJECT');
    const operationStatus = status === 'paused' ? 'DISABLE' : status === 'archived' ? 'DELETE' : null;
    if (operationStatus === null) throw new AdPlatformError('bad_request', 'STATUS_REFUSED');
    let path: string;
    let idsField: string;
    if (object.level === 'campaign') {
      path = 'campaign/status/update/';
      idsField = 'campaign_ids';
    } else if (object.level === 'ad_set') {
      path = 'adgroup/status/update/';
      idsField = 'adgroup_ids';
    } else if (object.level === 'ad') {
      path = 'ad/status/update/';
      idsField = 'ad_ids';
    } else {
      throw new AdPlatformError('bad_request', 'LEVEL_NOT_SUPPORTED');
    }
    await this.postJson(parsed.accessToken, path, {
      advertiser_id: parsed.advertiserId,
      [idsField]: [object.id],
      operation_status: operationStatus,
    });
  }
}
