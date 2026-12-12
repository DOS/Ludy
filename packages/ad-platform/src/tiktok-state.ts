// SPDX-License-Identifier: AGPL-3.0-only
// TikTok Ads read-only state reader (ADR-0043 amendment #8074, issue #8084, slice W6b).
// Reads campaign, ad group, and ad delivery/audit states via GET `<level>/get/` only.
// Platform text is tainted: only short normalized status tokens and safe reason codes are returned.
import type { Fetch } from '@ludy/channel';
import { AdPlatformError } from './index.ts';
import type { AdObjectStateSource, StateLevel, StateTarget } from './state-readers.ts';
import { TIKTOK_ADS_API_VERSION, TIKTOK_ADVERTISER_ID, tiktokHostsOnly } from './tiktok.ts';

const API_VERSION = /^v\d{1,3}(\.\d{1,2})?$/;
const OBJECT_ID = /^\d{1,32}$/;
const RATE_LIMITED_DELAY_MS = 10 * 60_000;

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);
const objectOf = (value: unknown): Json => (isRecord(value) ? value : {});

export interface TikTokAdStateReaderOptions {
  version?: string;
  fetch?: Fetch;
  now?: () => Date;
}

class TikTokStateApiError extends Error {
  readonly status: number;
  readonly apiCode: number | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(status: number, apiCode: number | undefined, retryAfterMs: number | undefined) {
    super(`TikTok answered ${status}`);
    this.name = 'TikTokStateApiError';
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
  if (error instanceof TikTokStateApiError) {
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
  if (!response.ok) throw new TikTokStateApiError(response.status, apiCode, retryAfterMs);
  if (!body || apiCode === undefined) throw new AdPlatformError('transient', 'BAD_RESPONSE');
  if (apiCode !== 0) throw new TikTokStateApiError(response.status, apiCode, retryAfterMs);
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

const LEVEL_MAP: Readonly<Record<StateLevel, { prefix: string; idField: string; idsField: string }>> = {
  campaign: { prefix: 'campaign', idField: 'campaign_id', idsField: 'campaign_ids' },
  ad_set: { prefix: 'adgroup', idField: 'adgroup_id', idsField: 'adgroup_ids' },
  ad: { prefix: 'ad', idField: 'ad_id', idsField: 'ad_ids' },
};

const slug = (text: string, max: number): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, max);

function idTextOf(value: unknown): string | null {
  const text =
    typeof value === 'string'
      ? value.trim()
      : typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
        ? String(value)
        : '';
  return OBJECT_ID.test(text) ? text : null;
}

// Extracts a short safe code from TikTok status metadata; never returns arbitrary raw platform sentences.
export function tiktokReasonOf(status: string, item: { secondary_status?: unknown; reject_code?: unknown; audit_status?: unknown }): string | null {
  const rawCode = item.reject_code;
  if (typeof rawCode === 'number' && Number.isInteger(rawCode) && rawCode > 0 && rawCode < 1e12) return `issue_${rawCode}`;
  if (typeof rawCode === 'string' && /^\d{1,12}$/.test(rawCode.trim())) return `issue_${rawCode.trim()}`;
  if (status === 'PENDING_REVIEW') return 'in_review';
  if (status === 'IN_PROCESS') return 'in_process';
  if (status === 'DISAPPROVED') {
    const secondary = typeof item.secondary_status === 'string' ? slug(item.secondary_status, 51) : '';
    if (secondary) return `feedback_${secondary}`;
    const audit = typeof item.audit_status === 'string' ? slug(item.audit_status, 51) : '';
    if (audit) return `feedback_${audit}`;
  }
  return null;
}

function normalizeTikTokState(item: Json): { status: string; reason: string | null } {
  const raw =
    (typeof item.secondary_status === 'string' && item.secondary_status.trim() !== ''
      ? item.secondary_status.trim()
      : typeof item.primary_status === 'string' && item.primary_status.trim() !== ''
        ? item.primary_status.trim()
        : typeof item.operation_status === 'string' && item.operation_status.trim() !== ''
          ? item.operation_status.trim()
          : '');
  if (raw === '') throw new AdPlatformError('unknown', 'NO_STATUS');
  const upper = raw.toUpperCase();
  let status: string;
  if (upper.endsWith('_AUDIT_DENY') || upper.endsWith('_DISAPPROVED')) {
    status = 'DISAPPROVED';
  } else if (upper.endsWith('_AUDIT') || upper.endsWith('_REAUDIT') || upper.includes('IN_REVIEW')) {
    status = 'PENDING_REVIEW';
  } else if (upper.endsWith('_DISABLE') || upper === 'DISABLE') {
    status = 'PAUSED';
  } else {
    status = upper.replace(/[^A-Z_]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 40);
  }
  if (!/^[A-Z_]{1,40}$/.test(status)) throw new AdPlatformError('unknown', 'NO_STATUS');
  return { status, reason: tiktokReasonOf(status, item) };
}

export class TikTokAdStateReader implements AdObjectStateSource {
  private readonly fetch: Fetch;
  private readonly version: string;
  private readonly now: () => Date;

  constructor(options: TikTokAdStateReaderOptions = {}) {
    const version = options.version ?? TIKTOK_ADS_API_VERSION;
    if (!API_VERSION.test(version)) throw new Error('invalid TikTok Ads API version');
    this.version = version;
    this.fetch = tiktokHostsOnly(options.fetch);
    this.now = options.now ?? (() => new Date());
  }

  async readState(secret: string, object: StateTarget, signal?: AbortSignal): Promise<{ status: string; reason: string | null } | null> {
    const { accessToken, advertiserId } = parseSecret(secret);
    if (!OBJECT_ID.test(object.id)) throw new AdPlatformError('bad_request', 'BAD_OBJECT');
    if (signal?.aborted) throw new AdPlatformError('transient', 'TIMEOUT');
    const level = LEVEL_MAP[object.level];
    if (!level) throw new AdPlatformError('bad_request', 'LEVEL_NOT_READABLE');
    const params = new URLSearchParams({
      advertiser_id: advertiserId,
      fields: JSON.stringify([level.idField, 'operation_status', 'primary_status', 'secondary_status']),
      filtering: JSON.stringify({ [level.idsField]: [object.id] }),
      page: '1',
      page_size: '10',
    });
    try {
      const response = await this.fetch(`https://business-api.tiktok.com/open_api/${this.version}/${level.prefix}/get/?${params.toString()}`, {
        method: 'GET',
        headers: { 'Access-Token': accessToken, accept: 'application/json' },
        ...(signal ? { signal } : {}),
      });
      const body = await readTikTokJson(response);
      const list = objectOf(body.data).list;
      if (!Array.isArray(list)) throw new AdPlatformError('transient', 'BAD_RESPONSE');
      const match = list.find((item) => isRecord(item) && idTextOf(item[level.idField]) === object.id);
      if (!match || !isRecord(match)) return null;
      return normalizeTikTokState(match);
    } catch (error) {
      if (signal?.aborted) throw new AdPlatformError('transient', 'TIMEOUT');
      throw mapError(error, this.now);
    }
  }
}
