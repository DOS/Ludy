// SPDX-License-Identifier: AGPL-3.0-only
// TikTok Ads live object management (ADR-0043 amendment #8074, issue #8084, slice W6b).
// Status transitions delegate exclusively to `this.writer.setStatus(...)` and `this.activator.activate(...)` so no
// raw platform status words are spelled in this file. Budget and schedule updates use `adgroup/update/` with exact
// Decimal string conversion and UTC timestamps.
import type { Fetch } from '@ludy/channel';
import { AdPlatformError } from './index.ts';
import type { AdActivator } from './activators.ts';
import type { AdManager, ManageStatus, ManageTarget, ManagedRead } from './managers.ts';
import { TIKTOK_ADS_API_VERSION, TIKTOK_ADVERTISER_ID, tiktokHostsOnly } from './tiktok.ts';
import { tiktokStatusOf } from './tiktok-activate.ts';
import { fromTikTokBudgetAmount, tiktokBudgetAmount, toTikTokUtcTime } from './tiktok-write.ts';
import type { AdWriter, AdWriterAccount } from './writer.ts';

const API_VERSION = /^v\d{1,3}(\.\d{1,2})?$/;
const OBJECT_ID = /^\d{1,32}$/;
const TIKTOK_UTC_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const RATE_LIMITED_DELAY_MS = 10 * 60_000;

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);
const objectOf = (value: unknown): Json => (isRecord(value) ? value : {});

export interface TikTokAdManagerOptions {
  writer: Pick<AdWriter, 'setStatus'>;
  activator: AdActivator;
  version?: string;
  fetch?: Fetch;
  now?: () => Date;
}

class TikTokManageApiError extends Error {
  readonly status: number;
  readonly apiCode: number | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(status: number, apiCode: number | undefined, retryAfterMs: number | undefined) {
    super(`TikTok answered ${status}`);
    this.name = 'TikTokManageApiError';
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
  if (error instanceof TikTokManageApiError) {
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
  if (!response.ok) throw new TikTokManageApiError(response.status, apiCode, retryAfterMs);
  if (!body || apiCode === undefined) throw new AdPlatformError('transient', 'BAD_RESPONSE');
  if (apiCode !== 0) throw new TikTokManageApiError(response.status, apiCode, retryAfterMs);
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

function resolveAccountId(secretAdvId: string, externalAccountId: string): string {
  if (!TIKTOK_ADVERTISER_ID.test(externalAccountId)) throw new AdPlatformError('bad_request', 'BAD_ACCOUNT');
  if (secretAdvId !== externalAccountId) throw new AdPlatformError('permission', 'ACCOUNT_MISMATCH');
  return externalAccountId;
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

function fromTikTokUtcTime(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (TIKTOK_UTC_TIME.test(trimmed)) return `${trimmed.replace(' ', 'T')}Z`;
  return trimmed;
}

export class TikTokAdManager implements AdManager {
  private readonly fetch: Fetch;
  private readonly version: string;
  private readonly now: () => Date;
  private readonly writer: Pick<AdWriter, 'setStatus'>;
  private readonly activator: AdActivator;

  constructor(options: TikTokAdManagerOptions) {
    const version = options.version ?? TIKTOK_ADS_API_VERSION;
    if (!API_VERSION.test(version)) throw new Error('invalid TikTok Ads API version');
    this.version = version;
    this.fetch = tiktokHostsOnly(options.fetch);
    this.now = options.now ?? (() => new Date());
    this.writer = options.writer;
    this.activator = options.activator;
  }

  async changeStatus(secret: string, object: ManageTarget, status: ManageStatus): Promise<void> {
    if (status === 'active') return this.activator.activate(secret, object);
    return this.writer.setStatus(secret, object, status);
  }

  async setBudget(secret: string, object: ManageTarget, account: AdWriterAccount, dailyBudget: string): Promise<void> {
    const parsed = parseSecret(secret);
    const advertiserId = resolveAccountId(parsed.advertiserId, account.externalAccountId);
    if (!OBJECT_ID.test(object.id)) throw new AdPlatformError('bad_request', 'BAD_OBJECT');
    const budget = tiktokBudgetAmount(dailyBudget, account.currency);
    await this.updateAdGroup(parsed.accessToken, advertiserId, object.id, { budget });
  }

  async setEndTime(secret: string, object: ManageTarget, endTime: string): Promise<void> {
    const parsed = parseSecret(secret);
    if (!OBJECT_ID.test(object.id)) throw new AdPlatformError('bad_request', 'BAD_OBJECT');
    const scheduleEndTime = toTikTokUtcTime(endTime);
    await this.updateAdGroup(parsed.accessToken, parsed.advertiserId, object.id, { schedule_end_time: scheduleEndTime });
  }

  private async updateAdGroup(accessToken: string, advertiserId: string, adgroupId: string, fields: Json): Promise<void> {
    try {
      const response = await this.fetch(`https://business-api.tiktok.com/open_api/${this.version}/adgroup/update/`, {
        method: 'POST',
        headers: { 'Access-Token': accessToken, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ advertiser_id: advertiserId, adgroup_id: adgroupId, ...fields }),
      });
      await readTikTokJson(response);
    } catch (error) {
      throw mapError(error, this.now);
    }
  }

  async read(secret: string, object: ManageTarget, account: AdWriterAccount): Promise<ManagedRead> {
    const parsed = parseSecret(secret);
    const advertiserId = resolveAccountId(parsed.advertiserId, account.externalAccountId);
    if (!OBJECT_ID.test(object.id)) throw new AdPlatformError('bad_request', 'BAD_OBJECT');
    if (object.level !== 'ad_set') {
      const { status } = await this.activator.readStatus(secret, object);
      return { status, dailyBudget: null, endTime: null };
    }
    const params = new URLSearchParams({
      advertiser_id: advertiserId,
      fields: JSON.stringify(['adgroup_id', 'operation_status', 'budget', 'schedule_end_time']),
      filtering: JSON.stringify({ adgroup_ids: [object.id], primary_status: 'STATUS_ALL' }),
      page: '1',
      page_size: '10',
    });
    try {
      const response = await this.fetch(`https://business-api.tiktok.com/open_api/${this.version}/adgroup/get/?${params.toString()}`, {
        method: 'GET',
        headers: { 'Access-Token': parsed.accessToken, accept: 'application/json' },
      });
      const body = await readTikTokJson(response);
      const list = objectOf(body.data).list;
      const match = Array.isArray(list) ? list.find((item) => isRecord(item) && idTextOf(item.adgroup_id) === object.id) : undefined;
      if (!match || !isRecord(match)) return { status: 'other', dailyBudget: null, endTime: null };
      const status = tiktokStatusOf(match.operation_status);
      const dailyBudget =
        match.budget !== undefined && match.budget !== null && match.budget !== ''
          ? fromTikTokBudgetAmount(match.budget, account.currency)
          : null;
      const endTime = fromTikTokUtcTime(match.schedule_end_time);
      return { status, dailyBudget, endTime };
    } catch (error) {
      throw mapError(error, this.now);
    }
  }
}
