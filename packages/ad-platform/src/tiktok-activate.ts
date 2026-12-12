// SPDX-License-Identifier: AGPL-3.0-only
// TikTok Ads activation of a launch's objects (ADR-0043 amendment #8074, issue #8084, slice W6b):
// `POST <level>/status/update/` with `operation_status: 'ENABLE'`, and read-only `GET <level>/get/` to read back status.
// Separate from `TikTokAdWriter` (`tiktok-write.ts`) so the one TikTok file that can turn delivery on is this file.
import type { Fetch } from '@ludy/channel';
import { AdPlatformError } from './index.ts';
import type { ActivateLevel, ActivateTarget, AdActivator, PlatformObjectStatus } from './activators.ts';
import { TIKTOK_ADS_API_VERSION, TIKTOK_ADVERTISER_ID, tiktokHostsOnly } from './tiktok.ts';

const API_VERSION = /^v\d{1,3}(\.\d{1,2})?$/;
const OBJECT_ID = /^\d{1,32}$/;
const RATE_LIMITED_DELAY_MS = 10 * 60_000;

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);
const objectOf = (value: unknown): Json => (isRecord(value) ? value : {});

export interface TikTokAdActivatorOptions {
  version?: string;
  fetch?: Fetch;
  now?: () => Date;
}

class TikTokActivateApiError extends Error {
  readonly status: number;
  readonly apiCode: number | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(status: number, apiCode: number | undefined, retryAfterMs: number | undefined) {
    super(`TikTok answered ${status}`);
    this.name = 'TikTokActivateApiError';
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

function mapError(error: unknown, now: () => Date): AdPlatformError {
  if (error instanceof AdPlatformError) return error;
  if (error instanceof TikTokActivateApiError) {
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
  if (!response.ok) throw new TikTokActivateApiError(response.status, apiCode, retryAfterMs);
  if (!body || apiCode === undefined) throw new AdPlatformError('transient', 'BAD_RESPONSE');
  if (apiCode !== 0) throw new TikTokActivateApiError(response.status, apiCode, retryAfterMs);
  return body;
}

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

const LEVEL_MAP: Readonly<Record<ActivateLevel, { prefix: string; idField: string; idsField: string }>> = {
  campaign: { prefix: 'campaign', idField: 'campaign_id', idsField: 'campaign_ids' },
  ad_set: { prefix: 'adgroup', idField: 'adgroup_id', idsField: 'adgroup_ids' },
  ad: { prefix: 'ad', idField: 'ad_id', idsField: 'ad_ids' },
};

// Maps a TikTok operation_status enum value to Ludy's PlatformObjectStatus.
export function tiktokStatusOf(value: unknown): PlatformObjectStatus {
  if (typeof value !== 'string') return 'other';
  const normalized = value.trim().toUpperCase();
  if (normalized === 'ENABLE' || normalized === 'STATUS_ENABLE') return 'active';
  if (normalized === 'DISABLE' || normalized === 'STATUS_DISABLE') return 'paused';
  if (normalized === 'DELETE' || normalized === 'STATUS_DELETE') return 'archived';
  return 'other';
}

function idTextOf(value: unknown): string | null {
  const text =
    typeof value === 'string'
      ? value.trim()
      : typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
        ? String(value)
        : '';
  return OBJECT_ID.test(text) ? text : null;
}

export class TikTokAdActivator implements AdActivator {
  private readonly fetch: Fetch;
  private readonly version: string;
  private readonly now: () => Date;

  constructor(options: TikTokAdActivatorOptions = {}) {
    const version = options.version ?? TIKTOK_ADS_API_VERSION;
    if (!API_VERSION.test(version)) throw new Error('invalid TikTok Ads API version');
    this.version = version;
    this.fetch = tiktokHostsOnly(options.fetch);
    this.now = options.now ?? (() => new Date());
  }

  async activate(secret: string, object: ActivateTarget): Promise<void> {
    const { accessToken, advertiserId } = parseSecret(secret);
    if (!OBJECT_ID.test(object.id)) throw new AdPlatformError('bad_request', 'BAD_OBJECT');
    const level = LEVEL_MAP[object.level];
    if (!level) throw new AdPlatformError('bad_request', 'LEVEL_NOT_ACTIVATABLE');
    try {
      const response = await this.fetch(`https://business-api.tiktok.com/open_api/${this.version}/${level.prefix}/status/update/`, {
        method: 'POST',
        headers: { 'Access-Token': accessToken, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          advertiser_id: advertiserId,
          [level.idsField]: [object.id],
          operation_status: 'ENABLE',
        }),
      });
      await readTikTokJson(response);
    } catch (error) {
      throw mapError(error, this.now);
    }
  }

  async readStatus(secret: string, object: ActivateTarget): Promise<{ status: PlatformObjectStatus }> {
    const { accessToken, advertiserId } = parseSecret(secret);
    if (!OBJECT_ID.test(object.id)) throw new AdPlatformError('bad_request', 'BAD_OBJECT');
    const level = LEVEL_MAP[object.level];
    if (!level) throw new AdPlatformError('bad_request', 'LEVEL_NOT_ACTIVATABLE');
    const params = new URLSearchParams({
      advertiser_id: advertiserId,
      fields: JSON.stringify([level.idField, 'operation_status']),
      filtering: JSON.stringify({ [level.idsField]: [object.id], primary_status: 'STATUS_ALL' }),
      page: '1',
      page_size: '10',
    });
    try {
      const response = await this.fetch(`https://business-api.tiktok.com/open_api/${this.version}/${level.prefix}/get/?${params.toString()}`, {
        method: 'GET',
        headers: { 'Access-Token': accessToken, accept: 'application/json' },
      });
      const body = await readTikTokJson(response);
      const list = objectOf(body.data).list;
      if (!Array.isArray(list)) return { status: 'other' };
      const match = list.find((item) => isRecord(item) && idTextOf(item[level.idField]) === object.id);
      return { status: isRecord(match) ? tiktokStatusOf(match.operation_status) : 'other' };
    } catch (error) {
      throw mapError(error, this.now);
    }
  }
}
